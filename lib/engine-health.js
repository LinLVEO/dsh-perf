// @ts-check
/**
 * dsh-perf / lib/engine-health.js —— 引擎存活状态机与自动日志结算判定。
 *
 * 为什么单独成模块（2026-12-01 验收结论）：原来这两段逻辑嵌在 `host.js` 的闭包里，selftest 只能
 * 用 `hostSrc.indexOf('...')` 断言"源码里有这行字"—— 实测把 bug 原样改回去、只把旧代码抄进注释，
 * 断言照样全绿。这就是假绿门禁。抽成纯函数后，selftest 能直接喂状态、断言输出。
 *
 * 分工：本模块只做**判定**（该不该结算、要不要重启、状态怎么迁移），落盘与 spawn 留在 host.js。
 */

/** 快照超过这么久没更新，就认为引擎不正常（配置 500ms、实测约 1.2s 一轮，留足余量）。 */
export const ENGINE_STALE_ALERT_MS = 10000
/** 首次判定异常之后，等这么久还没恢复才尝试重启（避免刚起就判断失误）。 */
export const ENGINE_RESTART_AFTER_MS = 30000
/** 插件加载后的宽限期：引擎要在 1.5s 后才被拉起，LHM 初始化约 2.7s 才写首份快照。 */
export const ENGINE_GRACE_MS = 15000

/**
 * 引擎自身的资源红线（P0-1 / P0-2 的**缓解**，不是根治）。
 *
 * 实测：引擎连续跑 4.7 小时，RSS 27.7MB → 375.7MB、句柄 253 → 28,848，且重启后从 27.7MB 重来。
 * 根因在 `HwBridge.dll`（LHM 的 Update 内部）与 PresentMon 通道，属第三方行为，
 * 短时间改不动，也不该由插件侧去猜。所以先做进程级缓解：过线就回收引擎，RSS/句柄回到起点。
 * 代价是回收瞬间有一次 1.5~3 秒的空窗（快照重新生成），由 watchdog 的 stale 状态明示。
 */
export const ENGINE_WS_LIMIT_MB = 600
export const ENGINE_HANDLES_LIMIT = 8000

/**
 * 引擎动作的执行策略（纯函数，便于离线断言）。
 *
 * `recycle` 与 `restart` 看着都是"杀掉再拉"，但**不能共用同一套复用判定**：
 * 回收时快照往往刚写过（age < 3s）、被杀掉的 child 也已置空，`ensureEngine()` 会认为
 * "还有引擎在干活"直接返回 `reused` —— 结果引擎被杀掉却没有新的起来，下一 tick 又判回收，
 * 变成"连环杀引擎"。所以 recycle 必须 force，并且要清掉引擎自身指标的 30 秒缓存
 * （否则重拉后仍读到旧的 700MB，立刻又超线）。
 */
export function spawnPolicy(action) {
  const recycle = action === 'recycle'
  return { force: recycle, resetSelfCache: recycle }
}

/**
 * 把 `spawnPolicy()` 的结论**执行**掉（策略与副作用的唯一接线点）。
 *
 * 为什么单独抽出来：上一轮验收证明，`spawnPolicy()` 本身有断言，但 host.js 里消费它的三行
 * （传 force / 清缓存 / 计数）没有任何用例 —— 把 `ensureEngine(policy.force)` 改回 `ensureEngine()`，
 * 门禁照样全绿。抽成这个函数后，三件事都通过 `deps` 注入，可以在离线断言到"到底调没调、参数对不对"。
 *
 * @param {'none'|'stale'|'recovered'|'restart'|'recycle'} action
 * @param {{
 *   resetSelfCache?: () => void,
 *   spawn?: (force: boolean) => string,
 *   countRecycle?: (spawnResult: string) => void,
 * }} deps
 * @returns {{ policy: {force:boolean, resetSelfCache:boolean}, result: string, recycled: boolean }}
 */
export function applySpawnPolicy(action, deps) {
  const d = deps || {}
  const policy = spawnPolicy(action)
  if (policy.resetSelfCache && typeof d.resetSelfCache === 'function') d.resetSelfCache()
  const result = typeof d.spawn === 'function' ? String(d.spawn(policy.force)) : 'failed:no-spawn'
  const recycled = action === 'recycle'
  // 计数按"动作发生"记，与 spawn 结果无关：用户关心的是回收了几次，不是成功了几次
  if (recycled && typeof d.countRecycle === 'function') d.countRecycle(result)
  return { policy, result, recycled }
}

/** 初始状态。字段都有明确含义，别再往 `downSec` 上叠"最近一次重启后的秒数"。 */
export function createEngineHealth() {
  return {
    stale: false,
    /** 第一次判定异常的墙钟；0 = 当前正常。恢复日志与 downSec 都以它为基准 */
    interruptedSince: 0,
    /** 本次中断已经持续多少秒（由 interpolatedSince 算，不因重启归零） */
    downSec: 0,
    /** 成功拉起引擎的次数（失败的尝试记 spawnFailures） */
    restarts: 0,
    spawnFailures: 0,
    /** ensureEngine 返回 reused / backoff 的次数：既不是成功也不是失败，单独看，别混进失败计数 */
    reusedSkips: 0,
    backoffSkips: 0,
    /** 因资源越线而回收的次数（P0-1/P0-2 缓解路径，与"挂掉重启"分开计） */
    recycleCount: 0,
    lastRestartAt: 0,
    /** 最近一次中断的真实时长（秒），恢复后才有效 */
    lastOutageSec: 0,
    lastReason: '',
  }
}

/**
 * 该结算哪些 pid：单段超时长，或连续低于阈值够久。
 * 与"快照是否刷新"无关 —— 引擎挂了正是最该把已有数据落盘的时刻（P1-4 的原始 bug 就是把这两件事绑在一起）。
 * @param {Map<number, {startTs:number, lastAbove:number}>} track
 * @param {number} now
 * @param {{ autoLogDurationSec:number, autoLogHoldSec:number }} cfg
 * @returns {number[]}
 */
export function pidsToSettle(track, now, cfg) {
  const out = []
  if (!(track instanceof Map)) return out
  const durationMs = Number(cfg && cfg.autoLogDurationSec) * 1000
  const holdMs = Number(cfg && cfg.autoLogHoldSec) * 1000
  for (const [pid, t] of track) {
    if (t === null || typeof t !== 'object') continue
    const lifeMs = now - Number(t.startTs || 0)
    const idleMs = now - Number(t.lastAbove || 0)
    if (lifeMs >= durationMs || idleMs >= holdMs) out.push(pid)
  }
  return out
}

/**
 * 推进一步引擎健康状态。纯函数：入参是一份状态与观测，返回新状态 + 该做什么。
 *
 * @param {ReturnType<typeof createEngineHealth>} state
 * @param {{ ageMs:number, now:number, uptimeMs:number, residentOwned:boolean }} input
 * @returns {{ state: ReturnType<typeof createEngineHealth>, action: 'none'|'stale'|'recovered'|'restart', outageSec:number, reason:string }}
 */
export function stepEngineHealth(state, input) {
  const s = Object.assign(createEngineHealth(), state || {})
  const now = Number(input && input.now) || 0
  const age = Number(input && input.ageMs)
  const uptimeMs = Number(input && input.uptimeMs) || 0

  // 正常：快照够新
  if (Number.isFinite(age) && age >= 0 && age <= ENGINE_STALE_ALERT_MS) {
    const recovered = s.interruptedSince !== 0
    const outageSec = recovered ? Math.max(1, Math.round((now - s.interruptedSince) / 1000)) : 0
    if (recovered) s.lastOutageSec = outageSec
    s.stale = false
    s.interruptedSince = 0
    s.downSec = 0
    s.lastReason = ''
    s.lastRestartAt = 0
    // 引擎活着、数据新鲜，但自己吃得太胖：回收（P0-1/P0-2 缓解）
    const wsMb = Number(input && input.engineWsMb)
    const handles = Number(input && input.engineHandles)
    const over = []
    if (Number.isFinite(wsMb) && wsMb >= ENGINE_WS_LIMIT_MB) over.push('rss=' + Math.round(wsMb) + 'MB')
    if (Number.isFinite(handles) && handles >= ENGINE_HANDLES_LIMIT) over.push('handles=' + handles)
    if (over.length > 0 && input && input.residentOwned === true) {
      s.lastReason = '引擎资源越线（' + over.join(' / ') + '），回收后重新采样'
      return { state: s, action: 'recycle', outageSec: 0, reason: s.lastReason, first: false }
    }
    return { state: s, action: recovered ? 'recovered' : 'none', outageSec, reason: '', first: false }
  }

  // 宽限期：插件刚加载，引擎可能还没被拉起（boot 在 1.5s，LHM 初始化 2.7s）
  if (uptimeMs < ENGINE_GRACE_MS) {
    return { state: s, action: 'none', outageSec: s.downSec, reason: '' }
  }

  const first = s.interruptedSince === 0
  if (first) {
    s.interruptedSince = now
    s.lastReason = !Number.isFinite(age) || age < 0
      ? '快照文件不存在'
      : '快照 ' + Math.round(age / 1000) + 's 未更新'
  }
  s.stale = true
  s.downSec = Math.max(1, Math.round((now - s.interruptedSince) / 1000))

  // 重启节奏以"上次重启"为锚；从没重启过就用首次异常时间
  const anchor = s.lastRestartAt > 0 ? s.lastRestartAt : s.interruptedSince
  if (input && input.residentOwned === true && now - anchor >= ENGINE_RESTART_AFTER_MS) {
    s.lastRestartAt = now
    return { state: s, action: 'restart', outageSec: s.downSec, reason: s.lastReason, first }
  }
  return { state: s, action: 'stale', outageSec: s.downSec, reason: s.lastReason, first }
}
