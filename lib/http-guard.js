// @ts-check
/**
 * dsh-perf / lib/http-guard.js —— `/perf/*` 的两道闸（P0-3）。
 *
 * 为什么单独成模块：这种判定必须能被 selftest **真跑**正例与负例。只断言"源码里有这一行"
 * 抓不到把 `cross-site` 判反、或者把 `Referer` 和 `Host` 比成两个不同字段这类错。
 *
 * 闸一（全部端点）：只接受本机。宿主若被 `--host 0.0.0.0` 暴露到局域网，这一层立刻生效。
 * 闸二（写端点）：必须同源。外部网页只要一张 `<img src="http://127.0.0.1:PORT/perf/reset">`
 *   就能清空统计、打开自动日志、拉起引擎持续写 CSV —— 这些都在闸二后面。
 *
 * 判定顺序为什么先看 `Sec-Fetch-Site`：它是浏览器自己打的标（页面脚本改不了），且
 * `<img>` / `<script>` 这类请求根本不会带 `Origin`，旧代码那种"只看 Origin"的写法对图片探测完全无效。
 * 纯本机脚本（curl / diagnose.ps1 / agent 工具）两个头都不带，按放行处理 —— 这是刻意的，
 * 否则 README 里每条示例都要先取一次 token。
 */

/**
 * 有**副作用**的端点：写盘、拉起进程、改内存状态。只读查询（snapshot/series/turns/slow/logs/alerts/self/debug/marks）不在此列。
 *
 * 判断标准不是"名字像不像写"，而是"跨站页面触发它会不会留下痕迹"：
 *   · `diag`   → 会写 `tmp\诊断报告.txt`（30 秒节流），反复触发就是反复写盘
 *   · `procs`  → 快照不在时会 spawn `perfcore.exe` 常驻采样
 *   · `trace`  → 拉起引擎并把 CSV 写进 `tmp\logs-manual`
 *   · `update` → 打 npm registry（外网请求）
 * 漏掉 `diag` / `procs` 是这一轮自查补上的：只按"写/读"直觉分类，会把这两个当成只读，于是跨站 `<img>`
 * 仍然能让宿主写文件、起进程。
 */
export const WRITE_ENDPOINTS = new Set(['reset', 'autolog', 'trace', 'compare', 'mark', 'update', 'diag', 'procs'])

/**
 * 只读但**有真实 CPU/IO 成本**的端点。它们跟副作用端点共用同一道同源闸，
 * 但单独一张表 —— 混进 `WRITE_ENDPOINTS` 会让「写」这个语义失真。
 * `logs` 之所以要挂上：它同步读盘，一次查询就能占住宿主事件循环几百毫秒，
 * 而跨站读它的内容本来就拿不到（全程没有 `Access-Control-Allow-Origin`），
 * 给跨站留门只剩坏处。
 */
export const COSTLY_ENDPOINTS = new Set(['logs'])

/** 需要过同源闸的端点（副作用 + 高成本）。 */
export function needsSameOrigin(endpoint) {
  return WRITE_ENDPOINTS.has(endpoint) || COSTLY_ENDPOINTS.has(endpoint)
}

/**
 * 本机地址判定：整个 127.0.0.0/8、IPv6 回环（含展开式），以及 IPv4-mapped 的两种写法
 * （`::ffff:127.0.0.1` 与十六进制 `::ffff:7f00:1`）。
 * 为什么要这么细：不同 Node 版本/平台报回来的 `remoteAddress` 形态不一样，
 * 只认字面量 `127.0.0.1` 会把真正的本机请求 403 掉。
 */
export function remoteIsLoopback(req) {
  const addr = String((req && req.socket && req.socket.remoteAddress) || '')
  if (addr === '::1' || addr === '0:0:0:0:0:0:0:1') return true
  // IPv4-mapped：`::ffff:127.0.0.1` 与十六进制写法 `::ffff:7f00:1` 都要认
  if (addr.startsWith('::ffff:')) {
    const tail = addr.slice(7)
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(tail)) return true
    const mapped = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail)
    if (mapped !== null) return (parseInt(mapped[1], 16) >> 8) === 0x7f
    return false
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)
}

/** `Origin` / `Referer` → `host:port`；解析不出来返回空串，调用方按拒绝处理（宁可错杀）。 */
export function headerOriginHost(value) {
  try {
    return new URL(String(value)).host
  } catch (error) {
    return ''
  }
}

/**
 * `Host` 头是不是本机的真实地址。
 *
 * 为什么必须有这一条（2026-12-01 实测）：`Host` 是闸二唯一的信任锚点，而它**完全由客户端给**。
 * 原始 socket 带 `Host: evil.example` + `Origin: http://evil.example` 时，两个头"互相一致"，
 * 闸二直接放行 —— 这正是 DNS rebinding 的形状：远程页面把域名 rebind 到 127.0.0.1 后，
 * 浏览器认为自己是同源，于是自动带上这两个头，闸一也过（连接来自 loopback）。
 * 因此改成两件事一起认：主机名必须是回环名，端口必须等于**这条连接实际的本地端口**
 * （`req.socket.localPort`，客户端伪造不了）。
 */
export function hostIsTrusted(req) {
  const headers = (req && req.headers) || {}
  const raw = String(headers.host || '')
  if (raw === '') return false
  let parsed
  try {
    parsed = new URL('http://' + raw)
  } catch (error) {
    return false
  }
  const name = parsed.hostname.toLowerCase()
  if (name !== '127.0.0.1' && name !== 'localhost' && name !== '::1' && name !== '[::1]') return false
  const localPort = req && req.socket ? req.socket.localPort : undefined
  if (typeof localPort === 'number' && localPort > 0) {
    const port = parsed.port === '' ? 80 : Number(parsed.port)
    if (port !== localPort) return false
  }
  return true
}

/**
 * 写端点的同源判定。返回 `''` = 放行，其他字符串＝拒绝原因（会被记进 `/perf/diag` 的 `security.denied`）。
 *
 * ⚠️ `same-site` **必须拒**：same-site 的含义是"同站点、不同端口也算"。受害者机上任何一个
 * `http://127.0.0.1:其它端口` 的页面（本地 dev server、本地工具的 UI、文档站）发的 `<img>`
 * 都会被浏览器标成 `same-site`，而 `<img>` 又不带 `Origin` —— 2026-12-01 实测这条路能让
 * `/perf/reset`、`/perf/mark`、`/perf/autolog` 真执行。只留 `same-origin`（真同源）
 * 与 `none`（用户直接在地址栏打开）。
 *
 * @param {{ headers?: Record<string, unknown> }} req
 */
export function writeGuardReason(req) {
  const headers = (req && req.headers) || {}
  const site = String(headers['sec-fetch-site'] || '')
  if (site === 'cross-site') return 'cross-site'
  if (site === 'same-site') return 'same-site'
  if (site !== '' && site !== 'same-origin' && site !== 'none') return 'unexpected-fetch-site:' + site
  if (!hostIsTrusted(req)) return 'untrusted-host:' + String(headers.host || '(none)')
  /**
   * 比较两边必须同口径：`headerOriginHost()` 返回的是 `new URL().host`（主机名已小写、去掉尾点），
   * 而 `headers.host` 是原样字符串。直接拿两者比，`Host: LOCALHOST:4608` 或 `127.0.0.1.:4608`
   * 会被判成跨源（2026-12-01 复验实测的误伤）。所以先把 Host 也规范化。
   */
  let host = ''
  try {
    host = new URL('http://' + String(headers.host || '')).host
  } catch (error) {
    return 'host-unparsable'
  }
  for (const key of ['origin', 'referer']) {
    const raw = headers[key]
    if (raw === undefined) continue
    const h = headerOriginHost(raw)
    if (h === '') return key + '-unparsable'
    if (h !== host) return key + '-mismatch:' + h
  }
  return ''
}

/**
 * 一次性判定：`{ ok: true }` 或 `{ ok: false, status, code, reason }`。
 * @param {{ headers?: Record<string, unknown>, socket?: { remoteAddress?: string }, method?: string, url?: string }} req
 * @param {string} endpoint 去掉 `/perf/` 前缀后的端点名
 */
export function guardRequest(req, endpoint) {
  if (!remoteIsLoopback(req)) {
    return { ok: false, status: 403, code: 'NOT_LOOPBACK', reason: 'not-loopback:' + String((req && req.socket && req.socket.remoteAddress) || '?') }
  }
  if (needsSameOrigin(endpoint)) {
    const reason = writeGuardReason(req)
    if (reason !== '') return { ok: false, status: 403, code: 'CROSS_SITE_BLOCKED', reason: 'write-guard:' + reason }
  }
  return { ok: true }
}
