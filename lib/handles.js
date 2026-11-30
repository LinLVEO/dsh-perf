// @ts-check
/**
 * dsh-perf / lib/handles.js —— 句柄（Node 活动资源）按类型对比与判读。
 *
 * 数据来源：`process.getActiveResourcesInfo()`（libuv 的活动资源列表）。它给的不是 Windows
 * 内核句柄对象（Mutant/File/Event），而是 **Node 层的资源类型**：定时器、TCP、文件请求、子进程…
 * 两者是不同层面的东西，别混：
 *   · libuv 资源涨 = 代码里有东西没关（setInterval 没 clear、socket 没 destroy、请求没回调完）
 *   · 内核句柄涨 = 更底层（这次 perfcore 泄漏的 Mutant 属于这一层，外部进程要用
 *     scripts/handle-probe.ps1 枚举 NtQuerySystemInformation 才能按类型切开）
 *
 * 为什么值得单独成模块：光看"句柄 300 个"没法行动；说"Timeout 30 秒内涨了 12 个"才指向具体的
 * clearInterval。类型→含义的对照表就是判读的依据，所以放在这里而不是散在 UI 里。
 */

/** Node/libuv 活动资源类型 → 人话含义（涨了大概率是什么没关）。 */
export const HANDLE_HINTS = {
  Timeout: '定时器（setTimeout / setInterval）—— 涨了基本就是有定时器没 clear',
  Immediate: 'setImmediate —— 涨了说明有立即回调在排队，通常是递归 setImmediate',
  TickObject: 'process.nextTick 队列对象 —— 大量积压说明微任务在打转',
  TCPWrap: 'TCP 套接字 —— 涨了说明连接没 destroy',
  TCPSocketWrap: 'TCP 套接字（socket 层）—— 同上',
  TCPServerWrap: 'TCP 服务端监听 —— 涨了说明 server 没 close',
  TCPConnectWrap: 'TCP 连接请求 —— 涨了说明有连接在等/挂着',
  UDPWrap: 'UDP 套接字',
  PipeWrap: '管道（子进程 stdio / 命名管道）',
  PipeConnectWrap: '管道连接请求',
  PipeServerWrap: '管道服务端监听',
  ProcessWrap: '子进程 —— 涨了说明 spawn 出来的进程没退出（最容易漏的一种）',
  FSReqCallback: '文件系统请求 —— 涨了说明文件句柄或请求没释放',
  FSEventWrap: '文件系统事件监听',
  FileHandle: '打开的文件句柄',
  TTYWrap: '终端',
  TTYWriteWrap: '终端写请求',
  Zlib: '压缩流',
  MessagePort: 'worker / 子进程通信端口',
  GetAddrInfoReqWrap: 'DNS 查询 —— 涨了说明域名解析在堆积',
  GetNameInfoReqWrap: '反向 DNS 查询',
  ShutdownWrap: '连接关闭流程',
  WriteWrap: '写请求',
  Signal: '信号监听',
  TLSWrap: 'TLS 会话',
}

/** 某类型的含义；未知类型给空串（不编造）。 */
export function hintOf(type) {
  return HANDLE_HINTS[type] || ''
}

/**
 * 两份类型快照做差。
 * @param {Record<string, number>} before
 * @param {Record<string, number>} after
 * @returns {{type:string, before:number, after:number, delta:number, hint:string}[]} 按 delta 降序
 */
export function diffByType(before, after) {
  const b = before && typeof before === 'object' ? before : {}
  const a = after && typeof after === 'object' ? after : {}
  const keys = new Set([...Object.keys(b), ...Object.keys(a)])
  const rows = []
  for (const type of keys) {
    const lo = Number(b[type]) || 0
    const hi = Number(a[type]) || 0
    rows.push({ type, before: lo, after: hi, delta: hi - lo, hint: hintOf(type) })
  }
  rows.sort((x, y) => y.delta - x.delta || y.after - x.after || x.type.localeCompare(y.type))
  return rows
}

/**
 * 判读：哪类在涨、涨得多不多。
 *
 * 阈值故意保守：单类 ≥5 个且占总增量的 ≥30% 才算"可疑"。这样一次抖动（Timeout 上下跳一两个）
 * 不会天天报警，而"Timeout 30 秒涨 12 个"这种真问题跑不掉。
 *
 * @param {Record<string, number>} before
 * @param {Record<string, number>} after
 * @param {{minDelta?:number, minShare?:number}} [opts]
 * @returns {{verdict:'rising'|'flat'|'falling', totalBefore:number, totalAfter:number, totalDelta:number,
 *   rising:{type:string,before:number,after:number,delta:number,hint:string}[],
 *   suspect:null|{type:string,delta:number,hint:string}, rows:ReturnType<typeof diffByType>}}
 */
export function judgeHandles(before, after, opts) {
  const o = Object.assign({ minDelta: 5, minShare: 0.3 }, opts || {})
  const rows = diffByType(before, after)
  const totalBefore = rows.reduce((s, r) => s + r.before, 0)
  const totalAfter = rows.reduce((s, r) => s + r.after, 0)
  const totalDelta = totalAfter - totalBefore
  const rising = rows.filter((r) => r.delta > 0)
  let suspect = null
  if (totalDelta > 0) {
    for (const r of rising) {
      if (r.delta >= o.minDelta && r.delta / totalDelta >= o.minShare) {
        suspect = { type: r.type, delta: r.delta, hint: r.hint }
        break
      }
    }
  }
  const verdict = totalDelta > 0 ? 'rising' : totalDelta < 0 ? 'falling' : 'flat'
  return { verdict, totalBefore, totalAfter, totalDelta, rising, suspect, rows }
}
