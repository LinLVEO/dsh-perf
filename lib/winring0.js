// @ts-check
/**
 * dsh-perf / lib/winring0.js —— WinRing0 内核驱动服务的清理（P0-4）。
 *
 * 背景：CPU 温度 / 频率 / 功耗走 MSR，要有 Ring0。`engine\HwBridge.dll` 里的 LibreHardwareMonitor
 * 在**首次以管理员身份运行**时会释放 `perfcore.sys` 并创建内核服务（服务名按进程名拼，即
 * `R0perfcore`；历史版本还留下过一个指向已删目录的 `R0perfcore-admin`）。
 * 实测的问题：进程退出后服务项继续留在注册表，`sc query R0perfcore` 永远能看到它，
 * 用户以为插件没卸干净。原来只能在 README 里教人手动 `sc delete`，现在在退出时自己清。
 *
 * 设计要点：
 *   · 幂等：服务本来就不存在就直接跳过（`sc query` 非 0）。
 *   · 可注入 runner：spawn 在测试里不存在，所以 `run` 可替换，状态机才能被 selftest 真跑。
 *   · 只在 Windows 做；非 Windows 返回 `skipped`。
 *   · 失败不抛：退出钩子里抛异常会污染宿主退出流程，所有错误只记进返回值。
 */
import { execFileSync } from 'node:child_process'

/** 默认要清的服务名：当前版本 + 历史版本遗留。 */
export const DEFAULT_SERVICES = ['R0perfcore', 'R0perfcore-admin']

function defaultRun(args) {
  try {
    const out = execFileSync('sc.exe', args, {
      encoding: 'utf8',
      // 1.5s：退出钩子里是串行调用（2 个服务 × query/stop/delete），给 5s 时最坏能把宿主退出拖住 20 秒
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, out: String(out) }
  } catch (error) {
    const status = typeof error.status === 'number' ? error.status : -1
    return { status, out: String((error.stdout || '') + (error.stderr || '')) }
  }
}

/** `sc stop` 的"本来就没在跑"：1056（已在停止态）/ 1062（服务未启动）都不算失败。 */
const ALREADY_STOPPED = new Set([1056, 1062])

/**
 * 停掉并删除 WinRing0 服务。
 * @param {{ services?: string[], run?: (args: string[]) => {status:number, out:string}, platform?: string }} [opts]
 * @returns {{ skipped?: string, services: string[], stopped: string[], deleted: string[], missing: string[], failed: {service:string, step:string, out:string}[] }}
 */
export function cleanupWinRing0(opts) {
  const o = opts || {}
  const platform = o.platform !== undefined ? o.platform : process.platform
  const services = Array.isArray(o.services) && o.services.length > 0 ? o.services : DEFAULT_SERVICES
  const run = typeof o.run === 'function' ? o.run : defaultRun
  const result = { services: services.slice(), stopped: [], alreadyStopped: [], deleted: [], missing: [], failed: [] }
  if (platform !== 'win32') {
    result.skipped = 'platform:' + platform
    return result
  }
  for (const service of services) {
    // 不存在就别动：`sc query` 对不存在的服务返回 1060（非 0）
    const q = run(['query', service])
    if (q.status !== 0) {
      result.missing.push(service)
      continue
    }
    const s = run(['stop', service])
    // 1056/1062 = 本来就没在跑；单独记一笔，别和"停成功"混为一谈
    if (s.status === 0) result.stopped.push(service)
    else if (ALREADY_STOPPED.has(s.status)) result.alreadyStopped.push(service)
    const d = run(['delete', service])
    if (d.status === 0) result.deleted.push(service)
    // 输出拆两段：原来把 stop 的输出拼在前面，200 字符截断后 delete 的原因容易被挤掉
    else result.failed.push({ service, step: 'delete', stopStatus: s.status, deleteStatus: d.status, stopOut: String(s.out || '').slice(0, 200), deleteOut: String(d.out || '').slice(0, 200) })
  }
  return result
}

/** 一句话摘要（日志用）：没有可报告的变化就返回空串。 */
export function describeCleanup(result) {
  if (result === null || typeof result !== 'object') return ''
  if (result.skipped) return 'skipped: ' + result.skipped
  const parts = []
  if (result.deleted.length > 0) parts.push('已删除服务 ' + result.deleted.join(','))
  if (Array.isArray(result.alreadyStopped) && result.alreadyStopped.length > 0) parts.push('本来就已停止 ' + result.alreadyStopped.join(','))
  if (result.failed.length > 0) parts.push('失败 ' + result.failed.map((f) => f.service + '/' + f.step + '(' + f.deleteStatus + ')').join(','))
  if (result.missing.length > 0 && parts.length === 0) parts.push('无残留服务')
  return parts.join('；')
}
