#!/usr/bin/env node
/**
 * dsh-perf / scripts/guard-live.mjs —— 端点防护的真链路验证（桩 ctx，不开宿主）。
 *
 * 为什么需要它：selftest 只能测纯函数（lib/http-guard.js）；而"守卫真的挂在路由前面吗、
 * 跨站请求真的拿到 403 吗"只有把 host.js 的路由 handler 真的挂到 http.Server 上打一遍才算数。
 * 宿主跑的是旧代码，重启才能生效，所以这里用桩 ctx 把插件骨架拉起来，自己起一个端口。
 *
 * 不做的：不注册 tools、不碰引擎（只打 diag/reset/snapshot/panel，这几条不会 spawn perfcore.exe）。
 *
 * Usage: node scripts/guard-live.mjs
 * Exit:  0 = 全部符合预期
 */
import http from 'node:http'
import { createRequire } from 'node:module'

const routes = []
const ctx = {
  on() {},
  /**
   * 顶层 effect **不执行**：`host.js` 里有一个「加载 1.5 秒后启动引擎」的 boot effect，
   * 执行它会在慢机器上留下孤儿 perfcore.exe（本脚本承诺不开引擎）。
   * 采样循环、日志清理同样被跳过 —— 本脚本只验 HTTP 层，不需要它们。
   */
  effect() { return () => {} },
  inject(names, fn) {
    if (!Array.isArray(names)) return
    if (names.includes('webServer')) {
      fn({
        // webServer 层必须执行：路由就是在这里注册的
        effect(f) { f() },
        webServer: {
          register(route) { routes.push(route); return () => {} },
        },
      })
    }
    // tools / 其它 service：不注册，避免污染进程
  },
}

const hostMod = await import('../host.js')
hostMod.apply(ctx, { tickMs: 60000, autoLogEnabled: false, maxSamples: 10 })

let pass = 0
let fail = 0
const check = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  PASS  ' + name) } else { fail += 1; console.log('  FAIL  ' + name + (detail === undefined ? '' : '  -> ' + detail)) }
}

const route = routes.find((r) => r.path === '/perf')
check('host.js registered the /perf prefix route', route !== undefined)
if (route === undefined) {
  console.log('result: ' + pass + ' passed, ' + fail + ' failed')
  process.exit(1)
}

const server = http.createServer((req, res) => {
  Promise.resolve(route.handler(req, res)).catch((error) => {
    try { res.writeHead(500); res.end(String(error && error.message)) } catch (e) { /* 忽略 */ }
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
console.log('  (桩端口 ' + port + ')')

/** 发一个请求；headers 可以放任意内容（http.request 不像 fetch 那样有 forbidden header 限制）。 */
function req(path, headers, method, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method: method || 'GET', headers: headers || {} }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    r.on('error', reject)
    if (body !== undefined) r.write(body)
    r.end()
  })
}

const HOST = '127.0.0.1:' + port
const json = (r) => { try { return JSON.parse(r.body) } catch (error) { return null } }

// 1) 只读端点：本机直连照常可用
const diag = await req('/perf/diag', { host: HOST })
check('GET /perf/diag → 200', diag.status === 200, String(diag.status))
const diagJson = json(diag)
check('/perf/diag exposes security section', diagJson !== null && typeof diagJson.security === 'object' && diagJson.security.loopbackOnly === true)
check('security section lists write endpoints', diagJson !== null && Array.isArray(diagJson.security.writeEndpoints) && diagJson.security.writeEndpoints.includes('reset'))

// 2) 跨站请求打写端点：必须 403（这就是"一张 <img src> 清空统计"的防线）
const crossReset = await req('/perf/reset', { host: HOST, 'sec-fetch-site': 'cross-site' })
check('cross-site GET /perf/reset → 403', crossReset.status === 403, String(crossReset.status) + ' ' + crossReset.body.slice(0, 80))
const crossBody = json(crossReset)
check('rejection carries CROSS_SITE_BLOCKED', crossBody !== null && crossBody.error && crossBody.error.code === 'CROSS_SITE_BLOCKED', crossReset.body.slice(0, 120))

// 3) 跨站打只读端点：不涉副作用，照常给
const crossSnap = await req('/perf/snapshot', { host: HOST, 'sec-fetch-site': 'cross-site' })
check('cross-site GET /perf/snapshot → 200 (只读不设闸)', crossSnap.status === 200, String(crossSnap.status))

// 3b) 有副作用但不是"看起来像写"的两个：diag 会写诊断报告，procs 会 spawn 引擎 —— 跨站必须挡
const crossDiag = await req('/perf/diag', { host: HOST, 'sec-fetch-site': 'cross-site' })
check('cross-site GET /perf/diag → 403 (会写诊断报告)', crossDiag.status === 403, String(crossDiag.status))
const crossProcs = await req('/perf/procs', { host: HOST, 'sec-fetch-site': 'cross-site' })
check('cross-site GET /perf/procs → 403 (会拉起引擎)', crossProcs.status === 403, String(crossProcs.status))

// 4) 同源页面（面板按钮）：放行
const sameReset = await req('/perf/reset', { host: HOST, 'sec-fetch-site': 'same-origin', origin: 'http://' + HOST })
check('same-origin GET /perf/reset → 200', sameReset.status === 200, String(sameReset.status) + ' ' + sameReset.body.slice(0, 80))

// 5) 本机脚本（curl 风格，不带 Origin/Sec-Fetch）：放行
const scriptReset = await req('/perf/reset', { host: HOST })
check('plain local script GET /perf/reset → 200', scriptReset.status === 200, String(scriptReset.status))

// 6) 外部 Origin 打写端点：403
const foreign = await req('/perf/autolog?enabled=true', { host: HOST, origin: 'http://evil.example' })
check('foreign Origin on /perf/autolog → 403', foreign.status === 403, String(foreign.status))

// 6b) same-site（= 127.0.0.1 的另一个端口，本地 dev server 就属于这种）必须拒：
//     实测过它原来被放行，<img> 不带 Origin 就能清统计。
const sameSite = await req('/perf/reset', { host: HOST, 'sec-fetch-site': 'same-site' })
check('same-site GET /perf/reset → 403', sameSite.status === 403, String(sameSite.status))

// 6c) Host 伪造（DNS rebinding 形状）：Host 与 Origin 互相一致，但主机名不是回环 → 403
const rebind = await req('/perf/reset', { host: 'evil.example', origin: 'http://evil.example' })
check('forged Host + matching Origin → 403 (DNS rebinding)', rebind.status === 403, String(rebind.status))

// 6d) Host 写的端口与这条连接的实际本地端口不一致 → 403（端口客户端伪造不了）
const wrongPort = await req('/perf/reset', { host: '127.0.0.1:1' })
check('Host port mismatch → 403', wrongPort.status === 403, String(wrongPort.status))

// 6e) Host 大小写与 Origin 大小写不同，但语义同源 → 必须放行（比较口径已统一）
const caseHost = await req('/perf/logs?since=-1h', { host: 'LOCALHOST:' + port, 'sec-fetch-site': 'same-origin', origin: 'http://localhost:' + port })
check('Host: LOCALHOST + Origin: localhost → 200（不误伤大小写）', caseHost.status === 200, String(caseHost.status))

// 6f) logs 有真实 IO 成本，跨站不再放行
const crossLogs = await req('/perf/logs?since=-1h', { host: HOST, 'sec-fetch-site': 'cross-site' })
check('cross-site GET /perf/logs → 403 (有成本)', crossLogs.status === 403, String(crossLogs.status))

// 6g) compare 的相对路径也必须落在 logs-manual 里（`..\` 穿越不能读沙箱外文件）
const traversed = await req('/perf/compare', { host: HOST, 'sec-fetch-site': 'same-origin', origin: 'http://' + HOST, 'content-type': 'application/json' }, 'POST',
  JSON.stringify({ files: ['..\\..\\package.json', '..\\..\\README.md'] }))
check('compare rejects ../ traversal instead of opening files', traversed.status === 200 && traversed.body.indexOf('只找到') >= 0, traversed.body.slice(0, 120))

// 7) 面板页本身可打开（跨站也能看，无副作用）
const panel = await req('/perf/panel')
check('GET /perf/panel → 200 html', panel.status === 200 && panel.body.indexOf('<html') >= 0, String(panel.status))

// 8) 拒绝记账进了 diag
const diag2 = await req('/perf/diag', { host: HOST })
const d2 = json(diag2)
check('diag counts denied requests', d2 !== null && d2.security.deniedTotal >= 2, d2 === null ? 'null' : String(d2.security.deniedTotal))

server.close()
console.log('')
console.log('result: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)
