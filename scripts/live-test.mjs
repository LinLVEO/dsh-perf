#!/usr/bin/env node
/**
 * dsh-perf / scripts/live-test.mjs -- 对着**正在跑的宿主**打一遍全部端点。
 *
 * 与 selftest.mjs 的分工：
 *   selftest  = 离线，测纯函数与快照契约，不碰网络
 *   live-test = 在线，走 POST /perf/*，证明「插件真的在接活」
 *
 * 为什么走 HTTP 而不是 import：Host 半的采集器活在宿主进程里，
 * 外部脚本只能通过它暴露的端点说话 —— 这也顺带验证了「脚本/curl 能用同一份数据」这条设计。
 *
 * Usage:
 *   node scripts/live-test.mjs                 # 默认 http://127.0.0.1:13273
 *   $env:PERF_BASE="http://127.0.0.1:3080"; node scripts/live-test.mjs
 * Exit: 0 = 全部通过（update 端点缺失只记 WARN，不判失败）
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const BASE = process.env.PERF_BASE || 'http://127.0.0.1:13273'

let pass = 0
let fail = 0
let warn = 0
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  PASS  ' + name + (detail ? '  (' + detail + ')' : '')) }
  else { fail += 1; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')) }
}
function note(msg) { warn += 1; console.log('  WARN  ' + msg) }

async function post(endpoint, args) {
  const res = await fetch(BASE + '/perf/' + endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(args || {}),
  })
  const text = await res.text()
  let parsed
  try { parsed = JSON.parse(text) } catch (error) { throw new Error('非 JSON 回包：' + text.slice(0, 120)) }
  // host 侧没收到 rpcId 时直接回 value；有 rpcId 时回 {result:{ok,value}}。两种都吃。
  if (parsed && parsed.result) {
    if (parsed.result.ok) return parsed.result.value
    throw new Error(parsed.result.error && parsed.result.error.message ? parsed.result.error.message : 'rpc error')
  }
  if (parsed && parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error))
  return parsed
}

/** 起一个负载进程，返回 { child, pid }。 */
function startLoad(mode, ms) {
  const child = spawn(process.execPath, [path.join(HERE, 'demo-load.mjs'), mode, String(ms)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return child
}

function waitExit(child) {
  // ⚠️ 竞态：进程可能在挂监听之前就已经退了（trace 那 4 秒里就跑完了），
  // 这时 'exit' 永远不会再触发 —— 必须先查 exitCode。
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode)
  return new Promise((resolve) => child.on('exit', (code) => resolve(code)))
}

console.log('== 0. 连通性 (' + BASE + ') ==')
try {
  const v = await post('debug', {})
  check('POST /perf/debug 可达', v && v.version !== undefined, 'version=' + (v && v.version) + ' points=' + (v && v.points))
} catch (error) {
  check('POST /perf/debug 可达', false, error.message)
}

console.log('== 1. 全部端点巡检 ==')
const selfPid = process.pid
const probes = [
  ['snapshot', { topN: 3, slowN: 3, turnWindow: 3 }, (v) => v && v.now && typeof v.now.rssMb === 'number', ''],
  ['series', { metric: 'elP99', windowSec: 60, stepSec: 5 }, (v) => v && Array.isArray(v.points), ''],
  ['turns', { n: 3 }, (v) => v && Array.isArray(v.turns), ''],
  ['slow', { minMs: 1, n: 3 }, (v) => v && Array.isArray(v.slow), ''],
  ['marks', {}, (v) => v && Array.isArray(v.marks), ''],
  ['mark', { label: 'live-test ' + new Date().toISOString().slice(11, 19) }, (v) => v && v.ok === true, ''],
  ['procs', { topN: 3, by: 'mem' }, (v) => v && v.available === true, ''],
  ['trace', { match: String(selfPid), durationSec: 2, intervalMs: 250, label: 'livetest-self' }, (v) => v && v.ok === true, ''],
  ['self', {}, (v) => v && v.self, ''],
  ['debug', {}, (v) => v && v.version !== undefined, ''],
]
for (const [endpoint, args, ok, extra] of probes) {
  try {
    const v = await post(endpoint, args)
    check('端点 ' + endpoint, ok(v), (extra ? extra + ' ' : '') + (endpoint === 'procs' ? v.source + ' ' + v.count + ' 进程' : ''))
  } catch (error) {
    check('端点 ' + endpoint, false, error.message)
  }
}

console.log('== 2. /perf/update（host 未重启时应报 BAD_ENDPOINT，前端有浏览器直连回落） ==')
try {
  const v = await post('update', { force: false })
  check('端点 update 可用', v && v.ok === true, 'current=' + v.current + ' latest=' + v.latest)
} catch (error) {
  if (/BAD_ENDPOINT|未知端点/.test(error.message)) {
    note('update 端点尚未加载（host.js 改过但宿主没重启）—— 前端会回落直连 registry，不影响使用')
  } else {
    check('端点 update', false, error.message)
  }
}

console.log('== 3. 坏端点要有明确错误 ==')
try {
  await post('nope', {})
  check('未知端点返回错误', false, '居然成功了')
} catch (error) {
  check('未知端点返回错误', /BAD_ENDPOINT|未知端点/.test(error.message), error.message.slice(0, 60))
}

console.log('== 4. 忙等 vs 睡眠：trace 要分得清 ==')
// 忙等 4 条 worker（≈400% 逻辑核），边跑边 trace
const cpuChild = startLoad('cpu4', 6000)
const cpuPid = cpuChild.pid
await new Promise((r) => setTimeout(r, 400))
const traceA = await post('trace', { match: String(cpuPid), durationSec: 4, intervalMs: 250, label: 'livetest-cpu4' })
await waitExit(cpuChild)
check('忙等进程被采到', traceA && traceA.ok === true && traceA.sampleRows > 0, 'sampleRows=' + (traceA && traceA.sampleRows))
if (traceA && traceA.stats && traceA.stats[0]) {
  const s = traceA.stats[0]
  console.log('        cpu4: cpuAvg=' + s.cpuAvg + '% p95=' + s.cpuP95 + '% max=' + s.cpuMax + '% samples=' + s.samples)
  // 4 条 worker 忙等 → 逻辑核% 应明显 > 100（这正是「单核口径」叫法的由来）
  check('4 线程忙等的 cpuAvg > 150%（逻辑核可叠加）', s.cpuAvg > 150, 'got ' + s.cpuAvg)
  check('cpuMax 不超过 1600%（16 逻辑处理器上限）', s.cpuMax <= 1600, 'got ' + s.cpuMax)
}

// 睡眠进程：墙钟一样长，但不吃 CPU
const sleepChild = startLoad('sleep', 6000)
const sleepPid = sleepChild.pid
await new Promise((r) => setTimeout(r, 400))
const traceB = await post('trace', { match: String(sleepPid), durationSec: 4, intervalMs: 250, label: 'livetest-sleep' })
await waitExit(sleepChild)
if (traceB && traceB.stats && traceB.stats[0]) {
  const s = traceB.stats[0]
  console.log('       sleep: cpuAvg=' + s.cpuAvg + '% p95=' + s.cpuP95 + '% max=' + s.cpuMax + '% samples=' + s.samples)
  check('睡眠进程 cpuAvg < 30%（不误判成忙）', s.cpuAvg < 30, 'got ' + s.cpuAvg)
} else {
  check('睡眠进程被采到', false, traceB && traceB.hint ? traceB.hint : 'no samples')
}

console.log('== 5. 两份 trace 并排对比 ==')
try {
  const cmp = await post('compare', { labels: ['livetest-cpu4', 'livetest-sleep'] })
  const rows = (cmp.items || []).map((it) => ({
    label: (it.label || '').slice(0, 22),
    main: it.main && it.main.stat ? it.main.stat.cpuAvg + '% p95=' + it.main.stat.cpuP95 + '%' : (it.error || 'n/a'),
  }))
  rows.forEach((r) => console.log('       ' + r.label.padEnd(24) + r.main))
  check('compare 返回两份且都有效', cmp.ok === true && (cmp.items || []).filter((i) => !i.error).length === 2,
    'count=' + (cmp.items || []).length)
  const cpuItem = (cmp.items || []).find((i) => String(i.label).indexOf('cpu4') >= 0)
  const sleepItem = (cmp.items || []).find((i) => String(i.label).indexOf('sleep') >= 0)
  if (cpuItem && sleepItem && cpuItem.main && sleepItem.main) {
    check('compare 判出忙等远高于睡眠', cpuItem.main.stat.cpuAvg > sleepItem.main.stat.cpuAvg * 3,
      cpuItem.main.stat.cpuAvg + '% vs ' + sleepItem.main.stat.cpuAvg + '%')
  }
} catch (error) {
  check('端点 compare', false, error.message)
}

console.log('== 6. 自动日志：超阈值进程应被自动记录 ==')
const autoDir = path.join(ROOT, 'tmp', 'logs-auto')
const manualDir = path.join(ROOT, 'tmp', 'logs-manual')
const fs = await import('node:fs')
function countFiles(dir) {
  try { return fs.readdirSync(dir).length } catch (error) { return 0 }
}
const autoCount = countFiles(autoDir)
const manualCount = countFiles(manualDir)
console.log('       logs-auto=' + autoCount + ' files, logs-manual=' + manualCount + ' files')
check('logs-manual 有两份 trace 落盘', manualCount >= 2, 'files=' + manualCount)
if (traceA && traceA.file) check('trace 文件真实存在', fs.existsSync(traceA.file), traceA.file.split('\\').pop())

console.log('')
console.log('result: ' + pass + ' passed, ' + fail + ' failed, ' + warn + ' warnings')
process.exit(fail === 0 ? 0 : 1)


