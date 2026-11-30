#!/usr/bin/env node
/**
 * dsh-perf / scripts/doc-check.mjs —— 发版前事实核对。
 *
 * 存在理由（2026-11-30）：0.2.2 已经发到 npm 之后才发现 README 里还写着
 * `lib/client.js`（早就移到包根）、`36 条断言`（实际 84）、`v0.2.1`（实际 0.2.2）、
 * `五个端点`（实际 17 个）。文档错误不影响功能，但已经发出去就改不了了。
 *
 * 所以把"能机械验证的声明"全部做成检查：版本三处一致、路径存在、
 * 数字与代码对齐、端点表覆盖全部 case、不该出现的开发叙事。
 *
 * 挂在 package.json 的 prepublishOnly 上 —— 任何一条不过，npm publish 直接中止。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const exists = (p) => fs.existsSync(path.join(ROOT, p))

let fail = 0
function check(name, ok, detail) {
  if (ok) {
    console.log('  PASS  ' + name)
  } else {
    fail += 1
    console.log('  FAIL  ' + name + (detail === undefined ? '' : '  ->  ' + detail))
  }
}

const readme = read('README.md')
const pkg = JSON.parse(read('package.json'))
const client = read('client.js')
const host = read('host.js')

// ---------- 1. 版本三处一致 ----------
console.log('== 版本一致 ==')
const clientVer = /const CLIENT_VERSION = '([^']+)'/.exec(client)
check('client.js 的 CLIENT_VERSION === package.json version',
  clientVer !== null && clientVer[1] === pkg.version,
  clientVer === null ? 'client.js 里找不到 CLIENT_VERSION' : 'client=' + clientVer[1] + ' pkg=' + pkg.version)

const readmeVer = /`v(\d+\.\d+\.\d+)`/.exec(readme)
check('README 头部版本 === package.json version',
  readmeVer !== null && readmeVer[1] === pkg.version,
  readmeVer === null ? 'README 头部找不到 `vX.Y.Z`' : 'readme=' + readmeVer[1] + ' pkg=' + pkg.version)

// ---------- 2. README 提到的项目内路径都存在 ----------
console.log('== 文档里的路径 ==')
const mentioned = [...new Set(readme.match(/(?:engine|lib|scripts|ui|docs|locale)\\[A-Za-z0-9_.\-]+/g) || [])]
for (const p of mentioned) {
  if (p.includes('.bak-')) continue // 文档里以 *.bak-* 泛指历史备份，不是具体路径
  check(p, exists(p))
}

// ---------- 3. 数字口径与代码对齐 ----------
console.log('== 数字口径 ==')
const toolCount = (host.match(/name: 'perf_/g) || []).length
const toolClaims = [...readme.matchAll(/(\d+)\s*个\s*`?perf_\*/g)].map((m) => Number(m[1]))
check('README 声明的工具数 === 代码里的工具数',
  toolClaims.length > 0 && toolClaims.every((n) => n === toolCount),
  'code=' + toolCount + ' readme=' + (toolClaims.join('/') || '未声明'))

const selftestSrc = read('scripts/selftest.mjs')
/**
 * 断言数必须取**运行时真值**：selftest 里不少 check() 在循环里执行多次，
 * 静态数 "check(" 的行数会得到 54，而实际跑 84 条。所以这里直接跑一遍。
 * 顺带也就把「自检是否通过」纳入发版门禁。
 */
let assertCount = 0
let selftestFailed = 0
try {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'selftest.mjs')], {
    encoding: 'utf8',
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const m = /result: (\d+) passed, (\d+) failed/.exec(out)
  if (m !== null) {
    assertCount = Number(m[1])
    selftestFailed = Number(m[2])
  }
} catch (error) {
  const text = String((error && error.stdout) || '') + String((error && error.stderr) || '')
  const m = /result: (\d+) passed, (\d+) failed/.exec(text)
  if (m !== null) {
    assertCount = Number(m[1])
    selftestFailed = Number(m[2])
  }
}
check('selftest 全部通过', selftestFailed === 0 && assertCount > 0, 'passed=' + assertCount + ' failed=' + selftestFailed)

const assertClaims = [...readme.matchAll(/(\d+)\s*条断言/g)].map((m) => Number(m[1]))
check('README 声明的断言数 === selftest 实际条数',
  assertClaims.length > 0 && assertClaims.every((n) => n === assertCount),
  'actual=' + assertCount + ' readme=' + (assertClaims.join('/') || '未声明'))

// ---------- 4. 端点表覆盖代码里全部 case ----------
console.log('== 端点覆盖 ==')
const epCases = [...new Set([...host.matchAll(/\n\s+case '([a-z]+)':/g)].map((m) => m[1]))]
const uncovered = epCases.filter((e) => !readme.includes('`' + e + '`'))
check('README 的端点表覆盖代码里全部 case',
  uncovered.length === 0,
  '未覆盖: ' + (uncovered.join(', ') || '无'))

// 端点分类必须与代码里的守卫名单一致：README 那句「有副作用的端点（…）」是使用者唯一的依据，
// 它和 lib/http-guard.js 的 WRITE_ENDPOINTS 漂移了，就会出现「文档说只读、实际要过同源闸」这种错。
const guardSrc = fs.readFileSync(path.join(ROOT, 'lib', 'http-guard.js'), 'utf8')
const mWriteSet = /export const WRITE_ENDPOINTS = new Set\(\[([^\]]*)\]\)/.exec(guardSrc)
const codeWrite = mWriteSet === null ? [] : [...mWriteSet[1].matchAll(/'([a-z-]+)'/g)].map((m) => m[1]).sort()
const mReadmeSide = /有副作用的端点（([^）]*)）/.exec(readme)
const docWrite = mReadmeSide === null ? [] : [...mReadmeSide[1].matchAll(/`([a-z-]+)`/g)].map((m) => m[1]).sort()
check('README 的副作用端点清单 === lib/http-guard.js 的 WRITE_ENDPOINTS',
  codeWrite.length > 0 && docWrite.join(',') === codeWrite.join(','),
  'doc=' + (docWrite.join(',') || '未声明') + ' code=' + codeWrite.join(','))

// ---------- 5. 不该出现在使用者文档里的东西 ----------
console.log('== 叙事与人称 ==')
const banned = [
  { re: /20\d\d-\d\d-\d\d/, why: '开发日期戳' },
  { re: /我们/, why: '第一人称复数' },
  { re: /本机/, why: '开发机视角' },
  { re: /做出来又删|踩过|判断错/, why: '开发过程叙述' },
]
for (const b of banned) {
  check('README 无「' + b.why + '」', !b.re.test(readme))
}

// ---------- 6. 发版必备文件齐全 ----------
console.log('== 发版文件 ==')
for (const f of ['README.md', 'LICENSE', 'package.json', 'cordis.patch.yml', 'diagnose.ps1']) {
  check(f + ' 存在', exists(f))
}
check('package.json 的 files 覆盖 diagnose.ps1', (pkg.files || []).includes('diagnose.ps1'))
check('package.json 的 files 覆盖 ui/panel.html', (pkg.files || []).includes('ui/panel.html'))
check('package.json 的 files 覆盖客户端新位置 client.js', (pkg.files || []).includes('client.js'))
check('package.json 不含已删除的 lib/client.js', !(pkg.files || []).includes('lib/client.js'))

console.log('')
if (fail > 0) {
  console.log(fail + ' 项不通过：修完再发版')
  process.exit(1)
}
console.log('全部通过，可以发版')
