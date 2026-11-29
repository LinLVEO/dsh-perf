/**
 * test-client-load.mjs -- 在 node 里模拟浏览器的模块加载器，验证 dsh-perf 的 client 半边能不能跑起来。
 *
 * 为什么要这么测：页签不出来时，「宿主没加载」和「client.js 自己抛错」是两回事，
 * 表现完全一样。这个脚本把 client.js 的 factory 真跑一遍，并把 apply 里对 slots 的
 * 注册调用记下来 —— 只要能拿到 register 记录，就说明代码本身是对的。
 *
 * 用法: node test-client-load.mjs
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const CLIENT = process.env.PERF_CLIENT || 'E:/dsh-plugins/dsh-perf/client.js'
const PROFILE = 'C:/Users/20838/.dsh/profiles/desktop'

let captured = null
const registrations = []

// 1. 伪造浏览器全局，拦住 __ModuleLoader__.load
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      captured = spec
    },
  },
  localStorage: {
    _v: {},
    getItem(k) { return this._v[k] ?? null },
    setItem(k, v) { this._v[k] = String(v) },
  },
  innerWidth: 1200,
  innerHeight: 800,
  addEventListener() {},
  removeEventListener() {},
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
}
globalThis.document = {
  querySelectorAll: () => [],
  querySelector: () => null,
}

// 2. 用 profile 的 node_modules 解析 react（和宿主用的同一份）
const req = createRequire(path.join(PROFILE, 'noop.js'))
let react
try {
  react = req('react')
  console.log('[ok] react resolved from profile:', typeof react.createElement === 'function' ? 'createElement ✓' : '??')
} catch (error) {
  console.log('[warn] react 不可解析，使用最小桩：' + error.message)
  react = {
    createElement: () => ({}),
    useEffect: () => {},
    useRef: () => ({ current: null }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
}

// 3. 执行 client.js（CommonJS 包装，用 eval 而不是 import，避免 node 把它当 ESM）
const source = readFileSync(CLIENT, 'utf8')
try {
  const fn = new Function('require', 'module', 'exports', source)
  const moduleObj = { exports: {} }
  fn((name) => {
    if (name === 'react') return react
    throw new Error('unexpected require: ' + name)
  }, moduleObj, moduleObj.exports)
  console.log('[ok] client.js 执行完成，未抛错')
} catch (error) {
  console.log('[FAIL] client.js 执行抛错：' + (error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n     ') : error))
  process.exit(1)
}

if (captured === null) {
  console.log('[FAIL] 没有调用 window.__ModuleLoader__.load —— 宿主永远看不到这个模块')
  process.exit(1)
}
console.log('[ok] __ModuleLoader__.load 被调用，id=' + captured.id + '，factory=' + typeof captured.factory)

// 4. 真跑 factory，拿到 exports
let exported = null
try {
  exported = captured.factory((name) => (name === 'react' ? react : (() => { throw new Error('unexpected require: ' + name) })()))
  console.log('[ok] factory 执行完成，导出键：' + Object.keys(exported || {}).join(', '))
} catch (error) {
  console.log('[FAIL] factory 抛错：' + (error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n     ') : error))
  process.exit(1)
}

if (!exported || typeof exported.apply !== 'function') {
  console.log('[FAIL] exports.apply 不是函数')
  process.exit(1)
}
console.log('[ok] exports.inject = ' + JSON.stringify(exported.inject))

// 5. 用一个假的 ctx 调 apply，看它到底注册了几个 slot
const fakeSlots = {
  inject(name, cb) {
    console.log('     slots.inject("' + name + '")')
    cb()
  },
  register(spec, comp) {
    registrations.push({ name: spec.name, id: spec.id, order: spec.order, label: typeof spec.label === 'function' ? spec.label() : spec.label, comp: typeof comp })
    return () => {}
  },
}
const fakeCtx = {
  slots: fakeSlots,
  get(name) { return name === 'slots' ? fakeSlots : undefined },
  interval() { return () => {} },
  effect() {},
  on() {},
}

try {
  exported.apply(fakeCtx)
} catch (error) {
  console.log('[FAIL] apply 抛错：' + (error && error.stack ? error.stack.split('\n').slice(0, 5).join('\n     ') : error))
  process.exit(1)
}

console.log('[ok] apply 执行完成，注册了 ' + registrations.length + ' 个 slot：')
for (const r of registrations) console.log('     ' + r.name + '  id=' + r.id + '  order=' + r.order + '  label=' + r.label + '  comp=' + r.comp)

if (registrations.length === 0) {
  console.log('[FAIL] 注册数为 0 —— 宿主那边什么都不会出现')
  process.exit(1)
}
console.log('')
console.log('结论：client.js 自身没问题，页签不出来就是宿主没加载这个模块（或 slot 名/时机不匹配）')

