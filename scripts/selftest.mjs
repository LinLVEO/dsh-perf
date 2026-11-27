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
    if (target.length > 0) {
      const one = target[0]
      check('live row has all 8 fields', one.pid !== undefined && one.ppid !== undefined && one.name !== undefined
        && one.cpu !== undefined && one.ws !== undefined && one.priv !== undefined
        && one.h !== undefined && one.th !== undefined)
    }
  }
}

console.log('')
console.log('result: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)
