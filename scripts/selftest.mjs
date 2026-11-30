#!/usr/bin/env node
/**
 * dsh-perf / scripts/selftest.mjs -- offline self-check.
 *
 * Verifies the pure trace logic (parsing, per-process stats, pid grouping,
 * process matching) WITHOUT booting the harness, so a code change can be
 * validated in ~50ms instead of waiting for a DSH restart.
 *
 * Also runs the same functions against the live snapshot produced by the FLC
 * engine (tmp/process-snapshot.json) when it exists, which proves the
 * end-to-end contract: engine JSON -> matcher -> stats.
 *
 * Usage:  node scripts/selftest.mjs
 * Exit:   0 = all pass, 1 = at least one failure
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readTraceRows, summarizeRows, summarizeGroups, pickTargets } from '../lib/trace-rows.js'
import { dayKey, autoFileName, appendSegment, scanStats, queryLogs, parseTime, readRows } from '../lib/logstore.js'
// 直接 import 宿主半拿真代码里的 cmpVersion（不是复制一份来测）
import { cmpVersion } from '../host.js'
import { describeError, writeReport, mark } from '../lib/diagnose.js'
// 端点防护是真代码，直接跑正例/负例（字符串断言抓不到"把 cross-site 判反了"这种错）
import { WRITE_ENDPOINTS as GUARD_WRITE, COSTLY_ENDPOINTS, guardRequest, writeGuardReason, remoteIsLoopback } from '../lib/http-guard.js'
// 引擎健康判定同样是纯函数，真跑状态迁移而不是查字符串
import { createEngineHealth, pidsToSettle, stepEngineHealth, spawnPolicy, applySpawnPolicy } from '../lib/engine-health.js'
// WinRing0 服务清理：注入假 runner，跑状态机（真去动系统服务的调用只在宿主退出时发生）
import { cleanupWinRing0, describeCleanup } from '../lib/winring0.js'
import { fitLine, judgeLeak, LEAK_DEFAULTS } from '../lib/leakdetect.js'
import { diffByType, judgeHandles, hintOf } from '../lib/handles.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) {
    pass += 1
    console.log('  PASS  ' + name)
  } else {
    fail += 1
    console.log('  FAIL  ' + name + (detail === undefined ? '' : '  -> ' + detail))
  }
}

console.log('== trace text parsing ==')
const csv = [
  '# label=demo',
  '# match=python',
  '# range=2026-11-27T10:00:00Z ~ 2026-11-27T10:00:04Z',
  '# interval_ms=500 samples=8',
  'ts,iso,pid,name,cpu_pct,ws_kb,priv_kb,handles,threads',
  '1000,2026-11-27T10:00:00Z,100,python.exe,10,100000,50000,10,4',
  '1500,2026-11-27T10:00:00Z,100,python.exe,20,110000,55000,11,4',
  '2000,2026-11-27T10:00:01Z,100,python.exe,60,130000,60000,12,5',
  '2500,2026-11-27T10:00:01Z,200,python.exe,50,900000,800000,300,20',
  '3000,2026-11-27T10:00:02Z,100,python.exe,30,120000,58000,13,5',
  '3500,2026-11-27T10:00:02Z,200,python.exe,80,950000,850000,310,21',
  'BROKEN,LINE,WITH,TOO,FEW',
  '',
].join('\n')

const rows = readTraceRows(csv)
check('skips # comments and header, keeps 6 rows', rows.length === 6, 'got ' + rows.length)
check('parses pid/name/cpu', rows[0].pid === 100 && rows[0].name === 'python.exe' && rows[0].cpu === 10)
check('drops malformed line', rows.every((r) => r.ts > 0))

console.log('== per-process statistics ==')
const pid100 = rows.filter((r) => r.pid === 100)
const s100 = summarizeRows(pid100)
check('samples counted', s100.samples === 4, 'got ' + s100.samples)
check('duration = last - first ts', s100.durMs === 2000, 'got ' + s100.durMs)
check('cpu avg = (10+20+60+30)/4 = 30', s100.cpuAvg === 30, 'got ' + s100.cpuAvg)
check('cpu max = 60', s100.cpuMax === 60, 'got ' + s100.cpuMax)
check('ws delta = 120000-100000 = 20000', s100.wsDeltaKb === 20000, 'got ' + s100.wsDeltaKb)
check('handles delta = 13-10 = 3', s100.handlesDelta === 3, 'got ' + s100.handlesDelta)

console.log('== pid grouping (the bug that produced fake -26MB) ==')
const groups = summarizeGroups(rows)
check('two groups for two pids', groups.length === 2, 'got ' + groups.length)
check('main instance = larger memory peak (pid 200)', groups[0].pid === 200, 'got ' + groups[0].pid)
check('pid200 ws peak = 950000', groups[0].stat.wsMaxKb === 950000, 'got ' + groups[0].stat.wsMaxKb)
check('mixed-everything would give a wrong delta; grouped delta for pid200 = 50000',
  groups[0].stat.wsDeltaKb === 50000, 'got ' + groups[0].stat.wsDeltaKb)

console.log('== process matching ==')
const list = [
  { pid: 1420, name: 'DeepSeek Harness.exe', cpu: 41 },
  { pid: 3020, name: 'DeepSeek Harness.exe', cpu: 12 },
  { pid: 640, name: 'python.exe', cpu: 80 },
]
check('name substring is case-insensitive', pickTargets(list, 'deepseek').length === 2)
check('pid exact match', pickTargets(list, '640').length === 1 && pickTargets(list, '640')[0].pid === 640)
check('pid is exact, does not prefix-match (14 must not hit 1420)', pickTargets(list, '14').length === 0)
check('empty match returns nothing', pickTargets(list, '   ').length === 0)
check('no match returns nothing', pickTargets(list, 'zzz').length === 0)

console.log('== live snapshot contract (engine -> matcher -> stats) ==')
// 这一段的条件是"本机此刻有没有引擎快照"，在干净克隆 / CI 上必然跳过。
// 所以它的条数单独计：README 只声明**固定条数**（与快照无关那部分），
// doc-check 也只看 `fixed:` 那一行 —— 否则「作者机 149、干净目录 142」会让 prepublishOnly 在 CI 上挂掉。
const beforeLive = { pass, fail }
const snapFile = path.join(ROOT, 'tmp', 'process-snapshot.json')
if (!fs.existsSync(snapFile)) {
  console.log('  SKIP  no live snapshot at ' + snapFile + ' (engine not running)')
} else {
  let snap = null
  try {
    snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'))
  } catch (error) {
    check('live snapshot parses as JSON', false, String(error && error.message))
  }
  if (snap !== null) {
    check('snapshot has process list', Array.isArray(snap.list) && snap.list.length > 20, 'n=' + (snap.list ? snap.list.length : 'none'))
    check('snapshot carries sys block', snap.sys !== undefined && typeof snap.sys.cpu === 'number')
    check('snapshot carries hw block', snap.hw !== undefined && typeof snap.hw.ok === 'number')
    // GPU 利用率由引擎自己算（perfcore.fl 的 gpu_util_fresh：独立 query + 数组式 PDH 求和）。
    // 口径是**整数百分比**（0..100），不是 ×1000 定点。
    check('snapshot hw carries gpu_util (0..100)', snap.hw !== undefined && typeof snap.hw.gpu_util === 'number'
      && snap.hw.gpu_util >= 0 && snap.hw.gpu_util <= 100, 'gpu_util=' + (snap.hw ? snap.hw.gpu_util : 'none'))
    const target = pickTargets(snap.list, 'exe')
    check('matcher works on live data', target.length > 0, 'matched ' + target.length)
    // 32 位有符号截断回归防护：SIZE_T 拆成 lo/hi 两个 int 槽时，>2GB 的进程会报负数
    // （2026-11-28 实测 python.exe 报 -789892 KB，引擎已用 mem_kb() 按无符号还原）
    const negRows = snap.list.filter((p) => Number(p.ws) < 0 || Number(p.priv) < 0)
    check('no negative ws/priv (32-bit signed truncation)', negRows.length === 0,
      negRows.length + ' rows negative, e.g. ' + (negRows[0] ? negRows[0].name + ' ws=' + negRows[0].ws + ' priv=' + negRows[0].priv : 'none'))
    if (target.length > 0) {
      const one = target[0]
      check('live row has all 8 fields', one.pid !== undefined && one.ppid !== undefined && one.name !== undefined
        && one.cpu !== undefined && one.ws !== undefined && one.priv !== undefined
        && one.h !== undefined && one.th !== undefined)
    }
  }
}

const livePass = pass - beforeLive.pass
const liveFail = fail - beforeLive.fail
console.log('live: ' + livePass + ' passed' + (liveFail > 0 ? ', ' + liveFail + ' failed' : '')
  + (fs.existsSync(snapFile) ? '' : ' (skipped: no engine snapshot)'))

console.log('== version comparison (update channel) ==')
check('0.1.2 > 0.1.1', cmpVersion('0.1.2', '0.1.1') === 1)
check('0.1.1 == 0.1.1', cmpVersion('0.1.1', '0.1.1') === 0)
check('0.1.10 > 0.1.9 (numeric, not lexical)', cmpVersion('0.1.10', '0.1.9') === 1)
check('1.0.0 > 0.99.99', cmpVersion('1.0.0', '0.99.99') === 1)
check('0.2.0-rc.1 < 0.2.0 (prerelease is smaller)', cmpVersion('0.2.0-rc.1', '0.2.0') === -1)
check('0.2.0-rc.2 > 0.2.0-rc.1', cmpVersion('0.2.0-rc.2', '0.2.0-rc.1') === 1)
check('0.0.0 < 0.1.1 (the npm placeholder tag)', cmpVersion('0.0.0', '0.1.1') === -1)

console.log('== client contract (module id / slot / manifest) ==')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
const hostSrc = fs.readFileSync(path.join(ROOT, 'host.js'), 'utf8')

// 模块 id 必须等于包名：宿主按 manifest name 建 boot 图 entry，不一致 → 前端永远不出现（2026-11-29 踩过）
const mId = /__ModuleLoader__\.load\(\{[\s\S]{0,200}?id:\s*'([^']+)'/.exec(clientSrc)
check('client.js declares a module id', mId !== null)
if (mId !== null) {
  check('client module id === package.json name', mId[1] === pkg.name, 'id=' + mId[1] + ' name=' + pkg.name)
}

// 前端只占 shell.bottom 一行（页签已从设计移除）
check('client registers shell.bottom', clientSrc.indexOf("'shell.bottom'") >= 0)
check('client does NOT register a conversation view (tab removed)', clientSrc.indexOf("name: 'conversation.view'") < 0 && clientSrc.indexOf('name: "conversation.view"') < 0)
check('client reads data from /perf/snapshot', clientSrc.indexOf('/perf/snapshot') >= 0)

// manifest 声明：engines / dsh.client / testedOn
check('package.json declares engines.dsh', !!(pkg.engines && typeof pkg.engines.dsh === 'string'), JSON.stringify(pkg.engines || null))
check('package.json declares dsh.client.platform=web', !!(pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web'))
check('package.json dsh.testedOn is a non-empty list', Array.isArray(pkg.dsh && pkg.dsh.testedOn) && pkg.dsh.testedOn.length > 0)

// 更新通道：不能只有"查"，必须有只读预演
check('host.js exports previewUpdate (read-only preview)', hostSrc.indexOf('export async function previewUpdate') >= 0)
check('update endpoint supports mode=preview', hostSrc.indexOf("mode === 'preview'") >= 0)

console.log('== endpoint guard: loopback + write-origin (P0-3) ==')
// 为什么要测：/perf/* 曾经对任何来源无条件响应，一张 <img src="http://127.0.0.1:PORT/perf/reset"> 就能清统计。
const reqOf = (remoteAddress, headers) => ({ socket: { remoteAddress }, headers: headers || {} })
const HOST = '127.0.0.1:4608'
// 读取预算测试用的小 CSV（用完即删，不留在 tmp 里）
const LOCAL_CSV_FOR_BUDGET = path.join(ROOT, 'tmp', '_selftest-budget.csv')
fs.mkdirSync(path.dirname(LOCAL_CSV_FOR_BUDGET), { recursive: true })
fs.writeFileSync(LOCAL_CSV_FOR_BUDGET, [
  '# label=budget',
  'ts,iso,pid,name,cpu_pct,ws_kb,priv_kb,handles,threads',
  '1000,2026-11-27T10:00:00Z,100,python.exe,10,100000,50000,10,4',
  '1500,2026-11-27T10:00:00Z,100,python.exe,20,110000,55000,11,4',
].join('\n') + '\n', 'utf8')
check('write endpoint list covers reset/autolog/trace/compare/mark/update/diag/procs',
  ['reset', 'autolog', 'trace', 'compare', 'mark', 'update', 'diag', 'procs'].every((e) => GUARD_WRITE.has(e)))
check('read endpoint list does NOT contain snapshot/series/turns/slow', !GUARD_WRITE.has('snapshot') && !GUARD_WRITE.has('series') && !GUARD_WRITE.has('turns') && !GUARD_WRITE.has('slow'))

// 闸一：非本机一律拒
const gLan = guardRequest(reqOf('192.168.1.20', { host: '192.168.1.20:4608' }), 'snapshot')
check('LAN address rejected even for a read endpoint', gLan.ok === false && gLan.code === 'NOT_LOOPBACK')
check('127.0.0.1 accepted', guardRequest(reqOf('127.0.0.1'), 'snapshot').ok === true)
check('::1 accepted', guardRequest(reqOf('::1'), 'snapshot').ok === true)
check('::ffff:127.0.0.1 accepted', guardRequest(reqOf('::ffff:127.0.0.1'), 'snapshot').ok === true)

// 闸二：写端点同源
const gCross = guardRequest(reqOf('127.0.0.1', { host: HOST, 'sec-fetch-site': 'cross-site' }), 'reset')
check('cross-site <img> on /perf/reset is blocked', gCross.ok === false && gCross.code === 'CROSS_SITE_BLOCKED',
  JSON.stringify(gCross))
const gOk = guardRequest(reqOf('127.0.0.1', { host: HOST, 'sec-fetch-site': 'same-origin', origin: 'http://' + HOST }), 'reset')
check('same-origin POST/GET on /perf/reset passes', gOk.ok === true, JSON.stringify(gOk))
const gScript = guardRequest(reqOf('127.0.0.1', { host: HOST }), 'reset')
check('plain local script (no Origin, no Sec-Fetch) passes', gScript.ok === true)
const gForeign = guardRequest(reqOf('127.0.0.1', { host: HOST, origin: 'http://evil.example' }), 'trace')
check('foreign Origin on a write endpoint is blocked', gForeign.ok === false && gForeign.code === 'CROSS_SITE_BLOCKED')
const gRef = guardRequest(reqOf('127.0.0.1', { host: HOST, referer: 'http://127.0.0.1:9999/page' }), 'autolog')
check('referer from another port is blocked (Host mismatch)', gRef.ok === false && gRef.code === 'CROSS_SITE_BLOCKED')
const gJunk = guardRequest(reqOf('127.0.0.1', { host: HOST, origin: 'not-a-url' }), 'mark')
check('unparsable Origin is blocked (fail closed)', gJunk.ok === false)
check('read endpoint still reachable cross-site (no side effect)', guardRequest(reqOf('127.0.0.1', { host: HOST, 'sec-fetch-site': 'cross-site' }), 'snapshot').ok === true)
check('/perf/panel itself is not a write endpoint', guardRequest(reqOf('127.0.0.1', { host: HOST, 'sec-fetch-site': 'cross-site' }), 'panel').ok === true)
check('writeGuardReason accepts sec-fetch-site=none (地址栏直开)', writeGuardReason({ headers: { host: HOST, 'sec-fetch-site': 'none' } }) === '')
// 2026-12-01 安全验收挖出来的两条真绕过，各留一条回归断言
check('same-site is rejected (127.0.0.1:其它端口的页面发 <img>)', writeGuardReason({ headers: { host: HOST, 'sec-fetch-site': 'same-site' } }) === 'same-site')
check('forged Host is rejected even with matching Origin (DNS rebinding)',
  writeGuardReason({ headers: { host: 'evil.example', origin: 'http://evil.example' } }).indexOf('untrusted-host') === 0)
check('Host whose port differs from socket.localPort is rejected',
  writeGuardReason({ headers: { host: '127.0.0.1:4608' }, socket: { localPort: 1234 } }).indexOf('untrusted-host') === 0)
check('Host matching socket.localPort passes',
  writeGuardReason({ headers: { host: '127.0.0.1:4608' }, socket: { localPort: 4608 } }) === '')
check('localhost hostname is accepted',
  writeGuardReason({ headers: { host: 'localhost:4608' }, socket: { localPort: 4608 } }) === '')
// 比较口径：Host 的原样串与 Origin 规范化后的 host 必须同口径，否则大小写/尾点会被误判跨源
check('Host: LOCALHOST + Origin: localhost 视为同源（大小写不误伤）',
  writeGuardReason({ headers: { host: 'LOCALHOST:4608', origin: 'http://localhost:4608' } }) === '')
check('Host with trailing dot still matches', writeGuardReason({ headers: { host: '127.0.0.1.:4608', origin: 'http://127.0.0.1:4608' } }) === '')
check('case-different foreign host is still rejected',
  writeGuardReason({ headers: { host: 'local:4608', origin: 'http://other:4608' } }).indexOf('untrusted-host') === 0 ||
  writeGuardReason({ headers: { host: 'local:4608', origin: 'http://other:4608' } }).indexOf('origin-mismatch') === 0)
const HOSTNAMES = { headers: { host: HOST } }
for (const addr of ['127.0.0.2', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
  check('loopback accepted: ' + addr, remoteIsLoopback({ socket: { remoteAddress: addr } }) === true)
}
check('non-loopback rejected: 10.0.0.5', remoteIsLoopback({ socket: { remoteAddress: '10.0.0.5' } }) === false)
// logs 有真实 IO 成本 → 与副作用端点共用一道闸
check('COSTLY_ENDPOINTS contains logs', COSTLY_ENDPOINTS.has('logs'))
check('cross-site /perf/logs is blocked (costly but read-only)', guardRequest(reqOf('127.0.0.1', { host: HOST, 'sec-fetch-site': 'cross-site' }), 'logs').ok === false)
check('same-origin /perf/logs passes', guardRequest(reqOf('127.0.0.1', { host: HOST, 'sec-fetch-site': 'same-origin', origin: 'http://' + HOST }), 'logs').ok === true)
// 读取预算：0 额度必须"不读"，不能退化成全量读（2026-12-01 复验实测的 P1）
check('readRows with zero budget reads nothing', readRows(LOCAL_CSV_FOR_BUDGET, 0).length === 0)
check('readRows with a byte budget still parses rows', readRows(LOCAL_CSV_FOR_BUDGET, 4096).length > 0)
check('diag exposes security section', hostSrc.indexOf('security: {') >= 0 && hostSrc.indexOf('deniedTotal') >= 0)
check('host.js imports the guard module', hostSrc.indexOf("from './lib/http-guard.js'") >= 0)

// 端点登记完整性：handle() 里每新增一个 case，都必须落进「副作用端点」或「只读端点」两张表之一。
// 这条是 2026-12-01 验收建议的：纯分类靠人记，迟早漏（diag/procs 第一版就漏了）。
const handleStart = hostSrc.indexOf('const handle = async (endpoint, args) => {')
const handleEnd = hostSrc.indexOf("code: 'BAD_ENDPOINT'")
const handleSrc = handleStart >= 0 && handleEnd > handleStart ? hostSrc.slice(handleStart, handleEnd) : ''
const cases = [...handleSrc.matchAll(/case\s+['"]([\w-]+)['"]\s*:/g)].map((m) => m[1])
const READ_ONLY_ENDPOINTS = new Set(['snapshot', 'series', 'turns', 'slow', 'marks', 'logs', 'alerts', 'self', 'debug', 'leaks', 'handles'])
const unclassified = cases.filter((c) => !GUARD_WRITE.has(c) && !READ_ONLY_ENDPOINTS.has(c))
// if/三目里带出来的端点字面量也算：if (endpoint === 'evil') 这种绕过不能被漏掉
const inlineEndpoints = [...handleSrc.matchAll(/endpoint\s*===\s*['"]([\w-]+)['"]/g)].map((m) => m[1])
const inlineUnclassified = inlineEndpoints.filter((c) => !GUARD_WRITE.has(c) && !READ_ONLY_ENDPOINTS.has(c))
check('every handle() case is classified (write or read-only)', cases.length > 0 && unclassified.length === 0, 'unclassified=' + unclassified.join(','))
check('no unclassified endpoint literal inside handle()', inlineUnclassified.length === 0, 'unclassified=' + inlineUnclassified.join(','))

console.log('== engine watchdog + auto-log settlement (P1-4) ==')
// 为什么是行为测试：这一节原来是 8 条 hostSrc.indexOf 字符串断言，2026-12-01 验收实测
// 「把 bug 改回去、只把旧代码抄进注释」仍然全绿 —— 等于没有门禁。判定已抽到 lib/engine-health.js。
const AUTO_CFG = { autoLogDurationSec: 60, autoLogHoldSec: 5 }
const mkTrack = (startTs, lastAbove) => new Map([[7, { startTs, lastAbove }]])
check('settle: 单段超时长 → 结算（闲置只有 100ms，只可能靠 duration 命中）', pidsToSettle(mkTrack(0, 59900), 60000, AUTO_CFG).length === 1)
check('settle: 连续低于阈值够久 → 结算', pidsToSettle(mkTrack(95000, 94000), 100000, AUTO_CFG).length === 1)
check('settle: 两样都没到 → 不结算', pidsToSettle(mkTrack(90000, 98000), 100000, AUTO_CFG).length === 0)
check('settle: 空表安全', pidsToSettle(new Map(), 1, AUTO_CFG).length === 0)
check('settle: 非 Map 入参不炸', pidsToSettle(null, 1, AUTO_CFG).length === 0)

const WD = { residentOwned: true }
const wd0 = createEngineHealth()
const grace = stepEngineHealth(wd0, { ageMs: -1, now: 1000, uptimeMs: 1000, ...WD })
check('watchdog: 加载宽限期内不判 stale', grace.action === 'none' && grace.state.stale === false)
const first = stepEngineHealth(grace.state, { ageMs: -1, now: 20000, uptimeMs: 20000, ...WD })
check('watchdog: 宽限期后判 stale', first.action === 'stale' && first.state.stale === true && first.first === true)
check('watchdog: 首次异常记下 interruptedSince', first.state.interruptedSince === 20000)
const after10s = stepEngineHealth(first.state, { ageMs: -1, now: 30000, uptimeMs: 30000, ...WD })
check('watchdog: downSec 从首次算（10s）', after10s.state.downSec === 10 && after10s.first === false)
const due = stepEngineHealth(after10s.state, { ageMs: -1, now: 50000, uptimeMs: 50000, ...WD })
check('watchdog: 满 30s 触发重启', due.action === 'restart')
const notOwned = stepEngineHealth(after10s.state, { ageMs: -1, now: 50000, uptimeMs: 50000, residentOwned: false })
check('watchdog: 不是自己起的引擎不重启', notOwned.action === 'stale')
const stillDown = stepEngineHealth(due.state, { ageMs: -1, now: 60000, uptimeMs: 60000, ...WD })
check('watchdog: 重启后 downSec 不归零（仍从首次算=40s）', stillDown.state.downSec === 40)
const back = stepEngineHealth(stillDown.state, { ageMs: 200, now: 62000, uptimeMs: 62000, ...WD })
check('watchdog: 恢复后 stale 清掉且记真实中断时长', back.action === 'recovered' && back.state.stale === false && back.state.lastOutageSec === 42)
check('watchdog: 恢复后 interruptedSince 归零', back.state.interruptedSince === 0)
check('watchdog: 恢复后 lastRestartAt 归零（下次异常重新等满 30s）', back.state.lastRestartAt === 0)
check('watchdog: 恢复后再异常能重新触发重启',
  stepEngineHealth(back.state, { ageMs: -1, now: 100000, uptimeMs: 100000, ...WD }).action === 'stale')

// P0-1 / P0-2 的缓解路径：引擎自己吃太胖就回收（RSS/句柄红线）
const healthy = createEngineHealth()
const recWs = stepEngineHealth(healthy, { ageMs: 100, now: 60000, uptimeMs: 60000, residentOwned: true, engineWsMb: 700, engineHandles: 100 })
check('watchdog: 引擎 RSS 越线 → 回收', recWs.action === 'recycle' && recWs.reason.indexOf('rss=') >= 0)
const recHd = stepEngineHealth(healthy, { ageMs: 100, now: 60000, uptimeMs: 60000, residentOwned: true, engineWsMb: 50, engineHandles: 9000 })
check('watchdog: 引擎句柄越线 → 回收', recHd.action === 'recycle' && recHd.reason.indexOf('handles=') >= 0)
check('watchdog: 不是自己起的引擎不回收',
  stepEngineHealth(healthy, { ageMs: 100, now: 60000, uptimeMs: 60000, residentOwned: false, engineWsMb: 700, engineHandles: 9000 }).action === 'none')
check('spawnPolicy: recycle 必须 force + 清指标缓存', spawnPolicy('recycle').force === true && spawnPolicy('recycle').resetSelfCache === true)
check('spawnPolicy: restart 不 force（保留复用判定）', spawnPolicy('restart').force === false && spawnPolicy('restart').resetSelfCache === false)

// 接线层：applySpawnPolicy 真的把 force / 清缓存 / 计数三件事做到位（上一轮验收指出这三行无断言）
const mkDeps = () => {
  const seen = { force: null, reset: 0, recycled: [] }
  return {
    seen,
    deps: {
      resetSelfCache: () => { seen.reset += 1 },
      spawn: (force) => { seen.force = force; return 'spawned' },
      countRecycle: (r) => { seen.recycled.push(r) },
    },
  }
}
const recDeps = mkDeps()
const recApplied = applySpawnPolicy('recycle', recDeps.deps)
check('applySpawnPolicy(recycle): spawn 收到 force=true', recDeps.seen.force === true)
check('applySpawnPolicy(recycle): 清指标缓存被调用', recDeps.seen.reset === 1)
check('applySpawnPolicy(recycle): 计数被调用一次', recDeps.seen.recycled.length === 1 && recApplied.recycled === true)
const rstDeps = mkDeps()
applySpawnPolicy('restart', rstDeps.deps)
check('applySpawnPolicy(restart): 不 force、不清缓存、不计数',
  rstDeps.seen.force === false && rstDeps.seen.reset === 0 && rstDeps.seen.recycled.length === 0)
const failDeps = mkDeps()
failDeps.deps.spawn = (force) => { failDeps.seen.force = force; return 'failed:引擎不存在' }
const failApplied = applySpawnPolicy('recycle', failDeps.deps)
check('applySpawnPolicy: spawn 失败也算一次回收', failApplied.recycled === true && failDeps.seen.recycled[0] === 'failed:引擎不存在')
// 接线存在性（弱断言：只能证明 host.js 走的是这个入口，证明不了参数；参数由上面 5 条行为断言覆盖）
check('host.js routes watchdog through applySpawnPolicy', hostSrc.indexOf('applySpawnPolicy(step.action') >= 0 && hostSrc.indexOf('ensureEngine(policy.force)') < 0)
check('watchdog: 资源正常不回收',
  stepEngineHealth(healthy, { ageMs: 100, now: 60000, uptimeMs: 60000, residentOwned: true, engineWsMb: 50, engineHandles: 100 }).action === 'none')

console.log('== winring0 service cleanup (P0-4) ==')
// 为什么可测：`sc.exe` 调用被抽成可注入的 runner，所以状态机（存在/不存在/删失败）能在离线跑，
// 而真正动系统服务只发生在宿主退出那一刻。
const fakeRun = (answers) => (args) => answers[args[0] + ':' + args[1]] || { status: 1, out: '' }
check('non-Windows is skipped', cleanupWinRing0({ platform: 'linux' }).skipped === 'platform:linux')
const rMissing = cleanupWinRing0({ platform: 'win32', run: fakeRun({}), services: ['R0perfcore'] })
check('missing service is left alone', rMissing.missing.length === 1 && rMissing.deleted.length === 0)
const rOk = cleanupWinRing0({
  platform: 'win32',
  services: ['R0perfcore'],
  run: fakeRun({ 'query:R0perfcore': { status: 0, out: '' }, 'stop:R0perfcore': { status: 0, out: '' }, 'delete:R0perfcore': { status: 0, out: '' } }),
})
check('existing service is stopped then deleted', rOk.stopped.length === 1 && rOk.deleted.length === 1)
const rFail = cleanupWinRing0({
  platform: 'win32',
  services: ['R0perfcore'],
  run: fakeRun({ 'query:R0perfcore': { status: 0, out: '' }, 'stop:R0perfcore': { status: 5, out: 'access denied' }, 'delete:R0perfcore': { status: 5, out: 'access denied' } }),
})
check('delete failure is reported instead of thrown', rFail.failed.length === 1 && rFail.failed[0].step === 'delete' && rFail.failed[0].deleteStatus === 5)
check('failed entry keeps stop and delete output apart', rFail.failed[0].stopOut !== undefined && rFail.failed[0].deleteOut !== undefined)
const rStopped = cleanupWinRing0({
  platform: 'win32',
  services: ['R0perfcore'],
  run: fakeRun({ 'query:R0perfcore': { status: 0, out: '' }, 'stop:R0perfcore': { status: 1062, out: 'not started' }, 'delete:R0perfcore': { status: 0, out: '' } }),
})
check('already-stopped service is recorded and still deleted', rStopped.alreadyStopped.length === 1 && rStopped.deleted.length === 1)
check('describeCleanup reports deletion', describeCleanup(rOk).indexOf('已删除服务') >= 0)
check('describeCleanup stays quiet when nothing was left behind', describeCleanup(rMissing) === '无残留服务')
// 热重载安全：退出钩子只能挂一次，否则每次重载都多一个 process.on('exit') 监听器
check('exit hook is registered once per process (reload-safe)',
  hostSrc.indexOf('EXIT_HOOK_FLAG') >= 0 && hostSrc.indexOf('globalThis[EXIT_CLEANUP_KEY]') >= 0)

console.log('== leak detection (slope + R²) ==')
// 为什么测这一节：这次的 perfcore 泄漏在图上要跑一小时才看得清，肉眼判"涨没涨"不可靠。
// 判定逻辑是纯函数，所以直接喂三种典型形状：线性上升（真泄漏）、水平线（稳定）、锯齿（假阳性来源）。
const mkSeries = (fn, n, stepMs) => Array.from({ length: n }, (_, i) => Object.assign({ ts: i * stepMs }, fn(i)))
const fitLin = fitLine([0, 1, 2, 3], [10, 20, 30, 40])
check('fitLine: 完美线性斜率 = 10', Math.abs(fitLin.slope - 10) < 1e-9, 'slope=' + fitLin.slope)
check('fitLine: 完美线性 R² = 1', Math.abs(fitLin.r2 - 1) < 1e-9, 'r2=' + fitLin.r2)
check('fitLine: 少于两点返回 0 斜率', fitLine([1], [5]).slope === 0)

const leakRss = mkSeries((i) => ({ rssMb: 100 + i * 2, handles: 200 + i * 3 }), 30, 10000)
const vLeak = judgeLeak(leakRss)
check('judgeLeak: 每 10 秒 +2MB → leaking', vLeak.verdict === 'leaking', vLeak.verdict + ' ' + vLeak.reasons.join(';'))
check('judgeLeak: 斜率归一到每分钟（2MB/10s = 12MB/min）', Math.abs(vLeak.rssSlopePerMin - 12) < 0.01, String(vLeak.rssSlopePerMin))
check('judgeLeak: 给出到达上限的预计分钟数', vLeak.etaRssMin !== null && vLeak.etaRssMin > 0, String(vLeak.etaRssMin))

const stable = mkSeries((i) => ({ rssMb: 100 + (i % 2), handles: 200 + (i % 3) }), 30, 10000)
check('judgeLeak: 水平/小幅抖动 → stable', judgeLeak(stable).verdict === 'stable', judgeLeak(stable).verdict)

const sawtooth = mkSeries((i) => ({ rssMb: i % 2 === 0 ? 100 : 180, handles: 200 }), 30, 10000)
check('judgeLeak: 大锯齿不算泄漏（R² 低）', judgeLeak(sawtooth).verdict !== 'leaking', judgeLeak(sawtooth).verdict)

const few = mkSeries((i) => ({ rssMb: 100 + i * 5, handles: 200 + i * 5 }), 3, 10000)
check('judgeLeak: 点太少判不了 → insufficient', judgeLeak(few).verdict === 'insufficient')

const shortSpan = mkSeries((i) => ({ rssMb: 100 + i * 5, handles: 200 }), 12, 5000)
check('judgeLeak: 跨度不足 2 分钟 → insufficient', judgeLeak(shortSpan).verdict === 'insufficient')

const handlesOnly = mkSeries((i) => ({ rssMb: 100, handles: 200 + i * 8 }), 30, 10000)
const vHnd = judgeLeak(handlesOnly)
check('judgeLeak: 只有句柄涨也算 leaking', vHnd.verdict === 'leaking' && Math.abs(vHnd.handlesSlopePerMin - 48) < 0.5,
  vHnd.verdict + ' ' + vHnd.handlesSlopePerMin)
check('judgeLeak: 阈值可覆盖（把句柄阈值调高就不算泄漏）',
  judgeLeak(handlesOnly, { handlesPerMin: 999 }).verdict !== 'leaking')
check('LEAK_DEFAULTS 提供默认阈值', LEAK_DEFAULTS.minPoints === 6 && LEAK_DEFAULTS.minSpanSec === 120 && LEAK_DEFAULTS.minR2 === 0.8)

console.log('== handle types (libuv resources) ==')
const hBefore = { Timeout: 10, TCPWrap: 2, FSReqCallback: 1 }
const hAfter = { Timeout: 22, TCPWrap: 2, ProcessWrap: 3 }
const hDiff = diffByType(hBefore, hAfter)
check('diffByType: 覆盖新增类型', hDiff.some((r) => r.type === 'ProcessWrap' && r.before === 0 && r.after === 3))
check('diffByType: 覆盖消失类型', hDiff.some((r) => r.type === 'FSReqCallback' && r.delta === -1))
check('diffByType: 按 delta 降序', hDiff[0].type === 'Timeout' && hDiff[0].delta === 12, hDiff[0].type + ' ' + hDiff[0].delta)
check('diffByType: 带人话含义', hDiff[0].hint.indexOf('定时器') >= 0, hDiff[0].hint)
const hJudge = judgeHandles(hBefore, hAfter)
check('judgeHandles: 总增量 = 14（13 → 27）', hJudge.totalDelta === 14, String(hJudge.totalDelta))
check('judgeHandles: 单类占比最高者被判可疑（Timeout 12/14）', hJudge.suspect !== null && hJudge.suspect.type === 'Timeout', JSON.stringify(hJudge.suspect))
check('judgeHandles: 阈值可覆盖', judgeHandles(hBefore, hAfter, { minDelta: 100 }).suspect === null)
const flat = judgeHandles({ Timeout: 5 }, { Timeout: 5 })
check('judgeHandles: 无变化判 flat', flat.verdict === 'flat' && flat.suspect === null)
const drop = judgeHandles({ Timeout: 9 }, { Timeout: 4 })
check('judgeHandles: 下降判 falling', drop.verdict === 'falling' && drop.totalDelta === -5)
check('hintOf: 未知类型返回空串（不编造）', hintOf('NoSuchType') === '')
console.log('== diagnostics contract (人看的 / 机器看的) ==')
// 机器看的：/perf/diag 的 JSON 必须带这些字段
check('host.js has diagReport()', hostSrc.indexOf('function diagReport(') >= 0)
check('host.js has reportLines() (human text)', hostSrc.indexOf('function reportLines(') >= 0)
check('host.js writes tmp\\诊断报告.txt', hostSrc.indexOf("'诊断报告.txt'") >= 0)
check('/perf/diag?format=text serves plain text', hostSrc.indexOf("format') === 'text'") >= 0)
check('startup banner prints version + services', hostSrc.indexOf('已加载 · 宿主') >= 0)
// 插件起不来时也要留报告：apply 必须包一层
check('apply is wrapped (applyInner + rethrow)', hostSrc.indexOf('function applyInner(') >= 0 && hostSrc.indexOf('throw error') > hostSrc.indexOf('function applyInner('))
// 版本门
// 版本区间只应有一个来源：package.json 的 engines.dsh（早期代码里硬编码过一份，改一处忘一处）
check('host version gate reads engines.dsh from package.json', hostSrc.indexOf('const ENGINE_RANGE') >= 0 && hostSrc.indexOf('pkg.engines') >= 0)
check('probeHost tries process.execPath path', hostSrc.indexOf('execPath') >= 0)
// mark() 名字撞车回归：host.js 里 perf_mark 工具也叫 mark，诊断符号必须走别名
check('reportLines uses diagMark (not shadowed by perf_mark)', hostSrc.indexOf('diagMark(d.') >= 0)
check('perf_mark tool function still exists as mark()', hostSrc.indexOf('function mark(args)') >= 0)
// 宿主目录必须回到安装根（trailing resources 少一级是实测过的 bug）
check('probeHost walks to install root (up:4 for resources/app/dsh)', hostSrc.indexOf('up: 4') >= 0)

// 人看的：diagnose.js 三个函数
check('diagnose.describeError keeps the message', describeError(new Error('boom')).indexOf('boom') >= 0)
check('diagnose.describeError survives null', typeof describeError(null) === 'string')
check('diagnose.writeReport writes a file', (() => {
  const f = path.join(ROOT, 'tmp', '_selftest-report.txt')
  const r = writeReport(f, ['a', 'b'])
  const ok = r.ok && fs.existsSync(f) && fs.readFileSync(f, 'utf8').indexOf('b') >= 0
  try { fs.rmSync(f, { force: true }) } catch (error) { /* 忽略 */ }
  return ok
})())
check('diagnose.mark renders three states', mark(true) === '✓' && mark(false) === '✗' && mark(null) === '?')

// 前端版本常量必须与 package.json 一致（否则 Console 里的自报版本会骗人）
const mClientVer = /const CLIENT_VERSION = '([^']+)'/.exec(clientSrc)
check('client.js declares CLIENT_VERSION', mClientVer !== null)
if (mClientVer !== null) {
  check('client CLIENT_VERSION === package.json version', mClientVer[1] === pkg.version, 'client=' + mClientVer[1] + ' pkg=' + pkg.version)
}
check('client.js logs its own load (DevTools evidence)', clientSrc.indexOf('[dsh-perf] client loaded') >= 0)

// 安装前置：诊断脚本 + 文档必须都提到它
const diagPs1 = path.join(ROOT, 'diagnose.ps1')
check('diagnose.ps1 exists', fs.existsSync(diagPs1))
if (fs.existsSync(diagPs1)) {
  const ps1 = fs.readFileSync(diagPs1, 'utf8')
  check('diagnose.ps1 checks engines range', ps1.indexOf('In-Range') >= 0)
  check('diagnose.ps1 checks profile patch mount', ps1.indexOf('perf-probe') >= 0)
  const bytes = fs.readFileSync(diagPs1)
  check('diagnose.ps1 has UTF-8 BOM (PS 5.1 needs it)', bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
}
const readmeSrc = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
const detailSrc = fs.readFileSync(path.join(ROOT, 'docs', 'DETAIL.md'), 'utf8')
check('README tells users to run diagnose.ps1 before install', readmeSrc.indexOf('先跑环境诊断') >= 0 && readmeSrc.indexOf('diagnose.ps1') >= 0)
check('DETAIL has "Before you install" section', detailSrc.indexOf('Before you install') >= 0)

console.log('== log store: naming / append / query (v0.1.3 一天一文件) ==')
const logDir = path.join(ROOT, 'tmp', '_selftest-logs')
fs.rmSync(logDir, { recursive: true, force: true })
{
  const t0 = Date.parse('2026-11-28T05:00:00Z')
  check('dayKey 按本地日', dayKey(t0) === '20261128', 'got ' + dayKey(t0))
  check('文件名同天同 pid 唯一', autoFileName('DeepSeek Harness.exe', 13516, t0) === 'auto-20261128-DeepSeek_Harness.exe-pid13516.csv',
    'got ' + autoFileName('DeepSeek Harness.exe', 13516, t0))
  check('进程名转义非法字符', autoFileName('a/b c.exe', 7, t0).indexOf('a_b_c.exe') > 0)

  // 追加：两次写同一个文件，header 只出现一次
  const seg = (ts, cpu) => ({ name: 'demo.exe', pid: 42, startTs: t0, rows: [{ ts, pid: 42, name: 'demo.exe', cpu, wsKb: 1024, privKb: 512, handles: 3, threads: 2 }] })
  const w1 = appendSegment(logDir, seg(t0 + 1000, 10))
  const w2 = appendSegment(logDir, seg(t0 + 2000, 300))
  check('第一次创建文件', w1.created === true && w1.rows === 1)
  check('第二次追加到同一文件', w2.created === false && w2.file === w1.file, 'files=' + (w2.file === w1.file))
  const text = fs.readFileSync(w2.file, 'utf8')
  const headerCount = text.split('\n').filter((l) => l.startsWith('ts,iso,')).length
  const dataLines = text.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#'))
  check('header 只写一次', headerCount === 1, 'headers=' + headerCount)
  check('两段数据都留在同一文件', dataLines.length === 3, 'header+rows=' + dataLines.length)

  // 查询：时间窗 + 聚合
  const q1 = queryLogs(logDir, { since: t0, until: t0 + 9000 })
  check('按时间窗查到 2 行', q1.matchedRows === 2, 'got ' + q1.matchedRows)
  check('聚合出 1 个进程', q1.groupCount === 1, 'got ' + q1.groupCount)
  check('cpu 峰值 = 300', q1.groups[0].cpuMax === 300, 'got ' + q1.groups[0].cpuMax)
  check('cpu 均值 = 155', q1.groups[0].cpuAvg === 155, 'got ' + q1.groups[0].cpuAvg)
  const q2 = queryLogs(logDir, { since: t0, until: t0 + 9000, minCpu: 100 })
  check('minCpu 过滤生效', q2.matchedRows === 1 && q2.groups[0].cpuMax === 300, 'rows=' + q2.matchedRows)
  const q3 = queryLogs(logDir, { since: t0 + 5000, until: t0 + 9000 })
  check('窗外时间查不到', q3.matchedRows === 0, 'rows=' + q3.matchedRows)

  // 相对时间
  const nowMs = Date.parse('2026-11-28T12:00:00Z')
  check('parseTime -30m', parseTime('-30m', nowMs) === nowMs - 30 * 60000)
  check('parseTime -2h', parseTime('-2h', nowMs) === nowMs - 2 * 3600000)
  check('parseTime ISO', parseTime('2026-11-28T00:00:00Z', nowMs) === Date.parse('2026-11-28T00:00:00Z'))
  check('parseTime 垃圾输入返回 null', parseTime('不是时间', nowMs) === null)

  // 大文件告警阈值（只算统计，不触发写盘）
  const st = scanStats(logDir)
  check('scanStats 统计到 1 个文件', st.files === 1 && st.bytes > 0, 'files=' + st.files + ' bytes=' + st.bytes)
}
fs.rmSync(logDir, { recursive: true, force: true })
try { fs.rmSync(LOCAL_CSV_FOR_BUDGET, { force: true }) } catch (error) { /* 忽略 */ }

console.log('')
console.log('result: ' + pass + ' passed, ' + fail + ' failed')
// fixed = 与"本机有没有引擎快照"无关的那部分；CI / 干净克隆上的门禁只认这一行
console.log('fixed: ' + (pass - livePass) + ' passed, ' + (fail - liveFail) + ' failed')
process.exit(fail === 0 ? 0 : 1)

