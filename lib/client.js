/**
 * dsh-perf client half -- session tab "performance" (+ optional floating panel).
 *
 * Layout (top to bottom):
 *   header      : version / sample points / self cost / float toggle / refresh
 *   KPI row     : process CPU, RSS, event-loop p99, handles
 *   system line : host CPU, host memory, disk C, CPU temp/power, GPU temp/power, total power
 *   process area: filter box + sort selector + limit selector, then full-field table
 *   turns       : wall = tools + model/wait (stacked bar)
 *   tools       : per-tool p50/p99/max/failures
 *   slow events : recent calls above threshold
 *
 * All strings are Chinese UI text. The whole file is kept ASCII-clean: every
 * non-ASCII character inside a string literal is written as a \uXXXX escape,
 * so it renders correctly no matter which encoding the loader uses.
 */
window.__ModuleLoader__.load({
  id: 'dsh-perf',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var react = require('react')
    var h = react.createElement
    var useEffect = react.useEffect
    var useRef = react.useRef
    var useState = react.useState
    var useMemo = react.useMemo

    var ctx = null
    var CLIENT_VERSION = 'perf-client-2026-11-27.3'

    var C = {
      brand: 'var(--dsw-alias-brand-primary, #4c8dff)',
      success: 'var(--dsw-alias-state-success-primary, #2da44e)',
      error: 'var(--dsw-alias-state-error-primary, #f85149)',
      warn: 'var(--dsw-alias-state-warn-primary, #d29922)',
      text: 'var(--dsw-alias-label-primary, #24292f)',
      muted: 'var(--dsw-alias-label-secondary, #57606a)',
      dim: 'var(--dsw-alias-label-tertiary, #6e7781)',
      cardBg: 'var(--dsw-alias-bg-layer-1, #f6f8fa)',
      subBg: 'var(--dsw-alias-bg-layer-2, #eaeef2)',
      border: 'var(--dsw-alias-border-l2, #d0d7de)',
      borderSubtle: 'var(--dsw-alias-border-l3, #eaeef2)',
    }

    async function rpc(endpoint, args) {
      var rpcId = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : 'perf-' + Date.now() + '-' + Math.random()
      var response
      try {
        response = await fetch('/perf/' + endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: rpcId,
            method: endpoint,
            payload: { args: args === undefined ? {} : args },
          }),
        })
      } catch (error) {
        throw new Error('fetch failed: ' + (error && error.message ? error.message : String(error)))
      }
      var parsed = await response.json().catch(function () { return {} })
      if (parsed && parsed.result && parsed.result.ok) return parsed.result.value
      var message = parsed && parsed.result && parsed.result.error
        ? parsed.result.error.message
        : 'HTTP ' + response.status
      throw new Error(message)
    }

    function fmtMs(v) {
      if (typeof v !== 'number' || !isFinite(v)) return '--'
      if (v >= 1000) return (v / 1000).toFixed(2) + 's'
      return v.toFixed(v >= 10 ? 0 : 1) + 'ms'
    }
    function fmtMb(v) {
      if (typeof v !== 'number' || !isFinite(v)) return '--'
      return v >= 1024 ? (v / 1024).toFixed(2) + ' GB' : v.toFixed(v >= 100 ? 0 : 1) + ' MB'
    }
    function fmtPct(v) {
      if (typeof v !== 'number' || !isFinite(v)) return '--'
      return v.toFixed(v >= 10 ? 0 : 1) + '%'
    }
    function heat(v, warnAt, badAt) {
      if (typeof v !== 'number' || !isFinite(v)) return C.dim
      if (v >= badAt) return C.error
      if (v >= warnAt) return C.warn
      return C.success
    }

    function cpuText(p) {
      var m = typeof p.cpuMilli === 'number' ? p.cpuMilli : (p.cpu || 0) * 1000
      var v = m / 1000
      return v >= 10 ? v.toFixed(0) + '%' : v.toFixed(1) + '%'
    }

    function Spark(points, opts) {
      var o = opts || {}
      var w = o.w || 200
      var hgt = o.h || 26
      var list = points || []
      if (list.length < 2) {
        return h('div', { style: { height: hgt + 'px', display: 'flex', alignItems: 'center', color: C.dim, fontSize: '10px' } },
          o.empty || '\u91c7\u6837\u4e2d\u2026')
      }
      var min = Infinity
      var max = -Infinity
      for (var i = 0; i < list.length; i += 1) {
        if (list[i].v < min) min = list[i].v
        if (list[i].v > max) max = list[i].v
      }
      var span = max - min
      if (span <= 0) span = 1
      var seg = []
      for (var j = 0; j < list.length; j += 1) {
        var x = (j / (list.length - 1)) * w
        var y = hgt - ((list[j].v - min) / span) * (hgt - 2) - 1
        seg.push((j === 0 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1))
      }
      return h('svg', {
        width: '100%', height: String(hgt), viewBox: '0 0 ' + w + ' ' + hgt,
        preserveAspectRatio: 'none', style: { display: 'block' },
      }, h('path', {
        d: seg.join(' '), fill: 'none', stroke: o.color || C.brand,
        strokeWidth: '1.5', vectorEffect: 'non-scaling-stroke',
      }))
    }

    function Card(label, value, sub, color) {
      return h('div', {
        style: {
          flex: '1 1 130px', minWidth: '118px', padding: '8px 11px', borderRadius: '10px',
          background: C.cardBg, border: '1px solid ' + C.borderSubtle,
          display: 'flex', flexDirection: 'column', gap: '1px',
        },
      },
      h('div', { style: { fontSize: '10px', color: C.dim } }, label),
      h('div', { style: { fontSize: '17px', fontWeight: 600, color: color || C.text, fontVariantNumeric: 'tabular-nums' } }, value),
      sub ? h('div', { style: { fontSize: '10px', color: C.muted } }, sub) : null)
    }

    function Section(title, right, children) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' } },
          h('div', { style: { fontSize: '12px', fontWeight: 600, color: C.text } }, title),
          right || null),
        children)
    }

    function readFloatFlag() {
      try {
        return window.localStorage.getItem('dsh-perf-float') === '1'
      } catch (error) {
        return false
      }
    }
    function writeFloatFlag(on) {
      try {
        window.localStorage.setItem('dsh-perf-float', on ? '1' : '0')
      } catch (error) { /* ignore */ }
    }

    /* ---------- process table (filter + sort + all fields) ---------- */

    var PROC_COLUMNS = [
      { key: 'name', label: '\u8fdb\u7a0b', align: 'left', width: '1.7fr' },
      { key: 'pid', label: 'PID', align: 'right', width: '.55fr' },
      { key: 'ppid', label: '\u7236PID', align: 'right', width: '.6fr' },
      { key: 'cpu', label: 'CPU%', align: 'right', width: '.62fr' },
      { key: 'wsKb', label: '\u5de5\u4f5c\u96c6', align: 'right', width: '.75fr' },
      { key: 'privKb', label: '\u79c1\u6709', align: 'right', width: '.72fr' },
      { key: 'handles', label: '\u53e5\u67c4', align: 'right', width: '.6fr' },
      { key: 'threads', label: '\u7ebf\u7a0b', align: 'right', width: '.55fr' },
    ]

    function ProcessArea(procs) {
      var filterPair = useState('')
      var filter = filterPair[0]
      var setFilter = filterPair[1]
      var sortPair = useState({ key: 'cpu', dir: -1 })
      var sort = sortPair[0]
      var setSort = sortPair[1]
      var limitPair = useState(30)
      var limit = limitPair[0]
      var setLimit = limitPair[1]

      var rows = procs && procs.available && procs.top ? procs.top : []

      var view = useMemo(function () {
        var q = String(filter || '').trim().toLowerCase()
        var list = rows
        if (q !== '') {
          list = rows.filter(function (p) {
            return String(p.name || '').toLowerCase().indexOf(q) >= 0 || String(p.pid) === q
          })
        }
        var key = sort.key
        var dir = sort.dir
        var sorted = list.slice().sort(function (a, b) {
          var av = key === 'cpu' ? (a.cpuMilli || 0) : a[key]
          var bv = key === 'cpu' ? (b.cpuMilli || 0) : b[key]
          if (typeof av === 'string' || typeof bv === 'string') {
            return String(av).localeCompare(String(bv)) * dir
          }
          return ((av || 0) - (bv || 0)) * dir
        })
        return { filtered: list.length, rows: sorted.slice(0, limit === 0 ? sorted.length : limit) }
      }, [filter, sort, limit, rows])

      var header = h('div', {
        style: {
          display: 'grid',
          gridTemplateColumns: PROC_COLUMNS.map(function (c) { return c.width }).join(' '),
          gap: '4px', fontSize: '10px', color: C.dim, padding: '4px 2px',
          borderBottom: '1px solid ' + C.border,
          position: 'sticky', top: 0, background: 'var(--dsw-alias-bg-base, #fff)', zIndex: 1,
        },
      }, PROC_COLUMNS.map(function (c) {
        var active = sort.key === c.key
        return h('span', {
          key: c.key,
          onClick: function () {
            setSort({ key: c.key, dir: active ? -sort.dir : (c.key === 'name' ? 1 : -1) })
          },
          style: {
            textAlign: c.align, cursor: 'pointer', userSelect: 'none',
            color: active ? C.brand : C.dim,
            fontWeight: active ? 600 : 400,
          },
        }, c.label + (active ? (sort.dir < 0 ? ' \u25bc' : ' \u25b2') : ''))
      }))

      var body = view.rows.map(function (p, i) {
        return h('div', {
          key: 'p-' + p.pid + '-' + i,
          style: {
            display: 'grid',
            gridTemplateColumns: PROC_COLUMNS.map(function (c) { return c.width }).join(' '),
            gap: '4px', fontSize: '11px', padding: '3px 2px',
            color: C.text, fontVariantNumeric: 'tabular-nums',
            borderBottom: '1px dashed ' + C.borderSubtle,
          },
        },
        h('span', { style: { color: C.brand, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: p.name }, p.name),
        h('span', { style: { textAlign: 'right', color: C.muted } }, String(p.pid)),
        h('span', { style: { textAlign: 'right', color: C.dim } }, String(p.ppid)),
        h('span', { style: { textAlign: 'right', color: heat(p.cpu, 40, 120) } }, cpuText(p)),
        h('span', { style: { textAlign: 'right' } }, fmtMb(p.wsKb / 1024)),
        h('span', { style: { textAlign: 'right', color: C.muted } }, fmtMb(p.privKb / 1024)),
        h('span', { style: { textAlign: 'right', color: C.muted } }, String(p.handles)),
        h('span', { style: { textAlign: 'right', color: C.dim } }, String(p.threads)))
      })

      var controls = h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        h('input', {
          value: filter,
          onChange: function (e) { setFilter(e.target.value) },
          placeholder: '\u8f93\u5165\u8fdb\u7a0b\u540d\u6216 PID \u8fc7\u6ee4\u2026',
          style: {
            flex: '1 1 200px', minWidth: '160px', padding: '4px 9px', fontSize: '11px',
            borderRadius: '7px', border: '1px solid ' + C.border,
            background: 'var(--dsw-alias-bg-base, #fff)', color: C.text, outline: 'none',
          },
        }),
        h('select', {
          value: String(limit),
          onChange: function (e) { setLimit(Number(e.target.value)) },
          style: {
            padding: '4px 6px', fontSize: '11px', borderRadius: '7px',
            border: '1px solid ' + C.border, background: 'var(--dsw-alias-bg-base, #fff)', color: C.text,
          },
        },
        [20, 30, 50, 100, 0].map(function (n) {
          return h('option', { key: 'lim' + n, value: String(n) }, n === 0 ? '\u5168\u90e8' : String(n) + ' \u884c')
        })),
        h('span', { style: { fontSize: '10px', color: C.dim } },
          '\u547d\u4e2d ' + view.filtered + ' / \u5171 ' + rows.length))

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
        controls,
        view.rows.length === 0
          ? h('div', { style: { fontSize: '11px', color: C.dim, padding: '10px 0' } },
            procs && procs.available ? '\u6ca1\u6709\u5339\u914d\u7684\u8fdb\u7a0b' : '\u5f15\u64ce\u4e0d\u53ef\u7528\uff1a' + (procs && procs.error ? procs.error : 'process-snapshot.json \u8bfb\u4e0d\u5230'))
          : h('div', {
            style: { maxHeight: '380px', overflow: 'auto', border: '1px solid ' + C.borderSubtle, borderRadius: '8px', padding: '0 6px' },
          }, header, body))
    }

    function TurnBar(t) {
      var total = t.wallMs > 0 ? t.wallMs : 1
      var toolPct = Math.max(0, Math.min(100, (t.toolMs / total) * 100))
      var top = Object.keys(t.toolTop || {}).map(function (k) { return k + ' ' + t.toolTop[k] + 'ms' })
        .slice(0, 3).join(', ')
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('div', { style: { display: 'flex', gap: '8px', fontSize: '10px', color: C.muted } },
          h('span', { style: { minWidth: '70px' } }, 'session ' + t.session + (t.turn !== undefined ? ' #' + t.turn : '')),
          h('span', null, 'wall ' + fmtMs(t.wallMs)),
          h('span', { style: { color: C.dim } }, 'tools ' + fmtMs(t.toolMs) + ' / model ' + fmtMs(t.modelMs))),
        h('div', {
          style: { height: '5px', borderRadius: '3px', background: C.subBg, overflow: 'hidden', display: 'flex' },
          title: top ? 'top: ' + top : '',
        },
        h('div', { style: { width: toolPct.toFixed(1) + '%', background: C.brand, height: '100%' } }),
        h('div', { style: { flex: '1', background: C.warn, opacity: 0.45, height: '100%' } })))
    }

    var TOOL_COLS = '1.6fr .6fr .8fr .8fr .7fr .5fr'

    function ToolTable(rows) {
      if (!rows || rows.length === 0) {
        return h('div', { style: { fontSize: '11px', color: C.dim, padding: '4px 0' } }, '\u6682\u65e0\u5de5\u5177\u8c03\u7528\u8bb0\u5f55')
      }
      var head = h('div', {
        style: {
          display: 'grid', gridTemplateColumns: TOOL_COLS, gap: '4px',
          fontSize: '10px', color: C.dim, padding: '2px 0', borderBottom: '1px solid ' + C.borderSubtle,
        },
      },
      h('span', null, '\u5de5\u5177'), h('span', { style: { textAlign: 'right' } }, '\u6b21\u6570'),
      h('span', { style: { textAlign: 'right' } }, '\u603b\u8ba1'), h('span', { style: { textAlign: 'right' } }, 'p99'),
      h('span', { style: { textAlign: 'right' } }, '\u6700\u5927'), h('span', { style: { textAlign: 'right' } }, '\u5931\u8d25'))
      var rowsEl = rows.map(function (t) {
        return h('div', {
          key: t.name,
          style: {
            display: 'grid', gridTemplateColumns: TOOL_COLS, gap: '4px', fontSize: '11px',
            padding: '2px 0', color: C.text, fontVariantNumeric: 'tabular-nums',
            borderBottom: '1px dashed ' + C.borderSubtle,
          },
        },
        h('span', { style: { color: C.brand } }, t.name),
        h('span', { style: { textAlign: 'right', color: C.muted } }, String(t.count)),
        h('span', { style: { textAlign: 'right' } }, fmtMs(t.totalMs)),
        h('span', { style: { textAlign: 'right', color: heat(t.p99, 500, 2000) } }, fmtMs(t.p99)),
        h('span', { style: { textAlign: 'right', color: heat(t.max, 1000, 4000) } }, fmtMs(t.max)),
        h('span', { style: { textAlign: 'right', color: t.errors > 0 ? C.error : C.dim } }, String(t.errors)))
      })
      return h('div', { style: { display: 'flex', flexDirection: 'column' } }, head, rowsEl)
    }

    function SlowList(list) {
      if (!list || list.length === 0) {
        return h('div', { style: { fontSize: '11px', color: C.dim, padding: '4px 0' } }, '\u6ca1\u6709\u8d85\u9608\u503c\u7684\u6162\u8c03\u7528')
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, list.map(function (s, i) {
        return h('div', {
          key: 'slow-' + i,
          style: {
            fontSize: '10px', padding: '3px 7px', borderRadius: '6px', background: C.cardBg,
            borderLeft: '3px solid ' + (s.ok ? C.warn : C.error),
            display: 'flex', gap: '8px', flexWrap: 'wrap', color: C.muted,
          },
        },
        h('span', { style: { color: C.text, fontWeight: 600 } }, s.tool),
        h('span', { style: { color: heat(s.ms, 800, 3000) } }, fmtMs(s.ms)),
        h('span', null, 'session ' + String(s.sessionId).slice(-8)),
        s.turn !== undefined ? h('span', null, 'turn ' + s.turn) : null,
        s.ok ? null : h('span', { style: { color: C.error } }, 'fail'))
      }))
    }

    function SystemLine(procs) {
      var sys = procs && procs.sys ? procs.sys : null
      var hw = procs && procs.hw ? procs.hw : null
      if (!sys && !hw) return null
      var parts = []
      if (sys) {
        parts.push('CPU ' + sys.cpu + '% / ' + sys.cores + ' \u6838')
        parts.push('\u5185\u5b58 ' + sys.mem_load + '% (' + sys.mem_avail_mb + '/' + sys.mem_total_mb + ' MB)')
        parts.push('C: ' + Math.round(sys.disk_c_free_mb / 1024) + '/' + Math.round(sys.disk_c_total_mb / 1024) + ' GB')
      }
      if (hw && hw.ok) {
        if (hw.cpu_temp > 0) parts.push('CPU ' + Math.round(hw.cpu_temp / 1000) + 'C / ' + Math.round(hw.cpu_pwr / 1000) + 'W')
        var gpuUtil = hw.gpu_load_pct != null ? hw.gpu_load_pct
          : (hw.gpu_load > 0 ? Math.round(hw.gpu_load / 1000) : -1)
        parts.push('GPU ' + Math.round(hw.gpu_temp / 1000) + 'C / ' + Math.round(hw.gpu_pwr / 1000) + 'W'
          + (gpuUtil >= 0 ? ' / ' + Math.round(gpuUtil) + '%' : '')
          + (hw.gpu_mem_mb > 0 ? ' / VRAM ' + hw.gpu_mem_mb + 'MB' : ''))
        if (hw.sys_pwr > 0) parts.push('\u6574\u673a ' + Math.round(hw.sys_pwr / 1000) + 'W')
        if (hw.fps > 0) parts.push('FPS ' + Math.round(hw.fps / 1000))
      }
      return h('div', {
        style: {
          fontSize: '11px', color: C.muted, padding: '5px 10px', borderRadius: '8px',
          background: C.cardBg, border: '1px solid ' + C.borderSubtle,
          display: 'flex', gap: '14px', flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums',
        },
      }, parts.map(function (p, i) { return h('span', { key: 'sys' + i }, p) }))
    }

    function PerfView() {
      var snapPair = useState(null)
      var snap = snapPair[0]
      var setSnap = snapPair[1]
      var errPair = useState('')
      var err = errPair[0]
      var setErr = errPair[1]
      var busyPair = useState(false)
      var busy = busyPair[0]
      var setBusy = busyPair[1]
      var seriesPair = useState({ cpu: [], rss: [], el: [] })
      var series = seriesPair[0]
      var setSeries = seriesPair[1]
      var floatPair = useState(readFloatFlag())
      var floatOn = floatPair[0]
      var setFloatOn = floatPair[1]
      var procsPair = useState(null)
      var procs = procsPair[0]
      var setProcs = procsPair[1]

      var load = react.useCallback(async function () {
        try {
          setErr('')
          var trio = await Promise.all([
            rpc('series', { metric: 'procCorePct', windowSec: 300, stepSec: 5, mode: 'max' }),
            rpc('series', { metric: 'rssMb', windowSec: 300, stepSec: 5, mode: 'avg' }),
            rpc('series', { metric: 'elP99', windowSec: 300, stepSec: 5, mode: 'max' }),
          ])
          setSeries({ cpu: trio[0].points, rss: trio[1].points, el: trio[2].points })
          var s = await rpc('snapshot', { topN: 12, slowN: 8, turnWindow: 12 })
          setSnap(s)
          try {
            setProcs(await rpc('procs', { topN: 500, by: 'cpu' }))
          } catch (procError) {
            setProcs({ available: false, error: String(procError && procError.message ? procError.message : procError) })
          }
        } catch (error) {
          setErr(String(error && error.message ? error.message : error))
        } finally {
          setBusy(false)
        }
      }, [])

      useEffect(function () {
        load()
        var dispose = ctx && ctx.interval ? ctx.interval(function () { load() }, 2000) : function () {}
        return dispose
      }, [])

      var now = snap && snap.now ? snap.now : null
      var wrap = { padding: '12px 16px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: '10px' }

      var header = h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
          fontSize: '10px', color: C.muted, paddingBottom: '3px', borderBottom: '1px solid ' + C.borderSubtle,
        },
      },
      h('span', { style: { fontWeight: 600, color: C.text } }, CLIENT_VERSION),
      h('span', null, '\u91c7\u6837 ' + (snap && snap.seriesLen !== undefined ? snap.seriesLen : 0) + ' \u70b9'),
      snap && snap.self ? h('span', null, '\u81ea\u8017 p50 ' + snap.self.p50Ms + 'ms / p99 ' + snap.self.p99Ms + 'ms') : null,
      procs && procs.source ? h('span', null, '\u8fdb\u7a0b\u6570\u636e ' + procs.source) : null,
      err ? h('span', { style: { color: C.error } }, err) : null,
      h('button', {
        type: 'button',
        onClick: function () { setFloatOn(!floatOn); writeFloatFlag(!floatOn) },
        style: {
          marginLeft: 'auto', padding: '2px 9px', borderRadius: '6px', cursor: 'pointer',
          background: 'transparent', color: floatOn ? C.brand : C.dim, border: '1px solid ' + C.border, fontSize: '10px',
        },
      }, floatOn ? '\u6d6e\u7a97\uff1a\u5f00' : '\u6d6e\u7a97\uff1a\u5173'),
      h('button', {
        type: 'button',
        onClick: function () { setBusy(true); load() },
        style: {
          padding: '2px 9px', borderRadius: '6px', cursor: 'pointer',
          background: 'transparent', color: busy ? C.dim : C.brand, border: '1px solid ' + C.border, fontSize: '10px',
        },
      }, busy ? '\u5237\u65b0\u4e2d' : '\u5237\u65b0'))

      var kpi = !now
        ? h('div', { style: { fontSize: '11px', color: C.dim } }, '\u7b49\u5f85\u7b2c\u4e00\u4e2a\u91c7\u6837\u70b9\u2026')
        : h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          Card('\u8fdb\u7a0b CPU', fmtPct(now.procCorePct), '\u5168\u673a ' + fmtPct(now.sysPct), heat(now.procCorePct, 60, 150)),
          Card('\u5185\u5b58 RSS', fmtMb(now.rssMb), '\u5806 ' + fmtMb(now.heapUsedMb)),
          Card('\u4e8b\u4ef6\u5faa\u73af p99', fmtMs(now.elP99), 'p50 ' + fmtMs(now.elP50) + ' / \u5cf0 ' + fmtMs(now.elMax), heat(now.elP99, 50, 200)),
          Card('\u53e5\u67c4 / \u6f02\u79fb', String(now.handles), fmtMs(now.driftMs), Math.abs(now.driftMs) > 50 ? C.error : C.success))

      var sparks = now ? h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } },
        h('div', { style: { flex: '1 1 170px', minWidth: '140px' } },
          h('div', { style: { fontSize: '9px', color: C.dim } }, 'CPU% (5min)'), Spark(series.cpu, { h: 24 })),
        h('div', { style: { flex: '1 1 170px', minWidth: '140px' } },
          h('div', { style: { fontSize: '9px', color: C.dim } }, 'RSS (5min)'), Spark(series.rss, { h: 24, color: C.success })),
        h('div', { style: { flex: '1 1 170px', minWidth: '140px' } },
          h('div', { style: { fontSize: '9px', color: C.dim } }, 'event loop p99 (5min)'), Spark(series.el, { h: 24, color: C.warn }))) : null

      var procTitle = '\u8fdb\u7a0b\uff08\u5355\u8fdb\u7a0b\u7c92\u5ea6 \u00b7 FLINT_CHAN \u5f15\u64ce\uff09'
      var procRight = procs && procs.available
        ? h('span', { style: { fontSize: '10px', color: C.dim } },
          procs.count + ' \u8fdb\u7a0b \u00b7 \u03a3CPU ' + procs.totals.cpu + '% \u00b7 ' + Math.round(procs.totals.ws / 1024) + ' MB \u00b7 ' + Math.round(procs.ageMs) + 'ms \u524d')
        : null

      return h('div', { style: wrap },
        header,
        kpi,
        sparks,
        SystemLine(procs),
        Section(procTitle, procRight, ProcessArea(procs)),
        Section('\u8f6e\u6b21\u5f00\u9500\uff08\u5899\u949f = \u5de5\u5177 + \u6a21\u578b/\u7b49\u5f85\uff09',
          snap ? h('span', { style: { fontSize: '10px', color: C.dim } }, '\u7d2f\u8ba1 ' + snap.turnTotal + ' \u8f6e') : null,
          snap && snap.recentTurns && snap.recentTurns.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } }, snap.recentTurns.slice(-6).map(function (t, i) {
              return h('div', { key: 'turn-' + i }, TurnBar(t))
            }))
            : h('div', { style: { fontSize: '11px', color: C.dim } }, '\u8fd8\u6ca1\u6709\u5b8c\u6574\u8f6e\u6b21')),
        Section('\u5de5\u5177\u8017\u65f6\u699c',
          snap ? h('span', { style: { fontSize: '10px', color: C.dim } }, '\u8c03\u7528 ' + snap.toolTotal + ' \u6b21 \u00b7 \u5931\u8d25 ' + snap.toolErrorTotal) : null,
          ToolTable(snap ? snap.tools : [])),
        Section('\u6162\u4e8b\u4ef6',
          snap && snap.config ? h('span', { style: { fontSize: '10px', color: C.dim } }, '\u9608\u503c ' + snap.config.slowToolMs + 'ms') : null,
          SlowList(snap ? snap.slow : [])),
        snap && snap.config
          ? h('div', { style: { fontSize: '9px', color: C.dim, paddingTop: '3px', borderTop: '1px solid ' + C.borderSubtle } },
            'tick ' + snap.config.tickMs + 'ms \u00b7 \u4fdd\u7559 ' + snap.config.retainSec + 's \u00b7 \u843d\u76d8 ' + snap.config.dir + ' \u00b7 tick \u5f02\u5e38 ' + snap.tickErrors)
          : null)
    }

    function PerfFloat() {
      var snapPair = useState(null)
      var snap = snapPair[0]
      var setSnap = snapPair[1]
      var openPair = useState(false)
      var open = openPair[0]
      var setOpen = openPair[1]
      var posPair = useState(function () {
        try {
          var raw = window.localStorage.getItem('dsh-perf-float-pos')
          if (raw) return JSON.parse(raw)
        } catch (error) { /* ignore */ }
        return { right: 18, bottom: 74 }
      })
      var pos = posPair[0]
      var setPos = posPair[1]
      var visPair = useState(readFloatFlag())
      var visible = visPair[0]
      var setVisible = visPair[1]
      var dragRef = useRef(null)

      useEffect(function () {
        async function tick() {
          setVisible(readFloatFlag())
          try {
            var v = await rpc('procs', { topN: 3, by: 'cpu' })
            setSnap(v)
          } catch (error) { /* keep quiet */ }
        }
        tick()
        var dispose = ctx && ctx.interval ? ctx.interval(tick, 2000) : function () {}
        return dispose
      }, [])

      useEffect(function () {
        function onMove(e) {
          var d = dragRef.current
          if (!d) return
          var right = Math.max(4, window.innerWidth - e.clientX - d.offX)
          var bottom = Math.max(4, window.innerHeight - e.clientY - d.offY)
          setPos({ right: Math.round(right), bottom: Math.round(bottom) })
        }
        function onUp() {
          if (!dragRef.current) return
          dragRef.current = null
          try { window.localStorage.setItem('dsh-perf-float-pos', JSON.stringify(pos)) } catch (error) { /* ignore */ }
        }
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
        return function () {
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', onUp)
        }
      }, [pos])

      if (!visible || !snap || !snap.available) return null
      var sys = snap.sys || null
      var top = snap.top && snap.top.length ? snap.top[0] : null

      var box = {
        position: 'fixed', right: pos.right + 'px', bottom: pos.bottom + 'px', zIndex: 9998,
        background: 'var(--dsw-alias-bg-layer-1, #fff)', color: C.text,
        border: '1px solid ' + C.border, borderRadius: '10px',
        boxShadow: '0 3px 14px rgba(0,0,0,0.15)', fontSize: '11px',
        userSelect: 'none', pointerEvents: 'auto', overflow: 'hidden', fontVariantNumeric: 'tabular-nums',
      }
      var handleDown = function (e) {
        dragRef.current = { offX: e.clientX - (window.innerWidth - pos.right), offY: e.clientY - (window.innerHeight - pos.bottom) }
      }

      return h('div', { style: box },
        h('div', {
          onMouseDown: handleDown,
          style: {
            display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 9px',
            cursor: 'move', background: C.cardBg, borderBottom: open ? '1px solid ' + C.borderSubtle : 'none',
          },
        },
        h('span', { style: { color: C.brand, fontWeight: 600 } }, '\u6027\u80fd'),
        sys ? h('span', { style: { color: heat(sys.cpu, 60, 90) } }, sys.cpu + '%') : null,
        top ? h('span', { style: { color: C.muted } }, String(top.name).slice(0, 14)) : null,
        h('button', {
          type: 'button',
          onClick: function (e) { e.stopPropagation(); setOpen(!open) },
          style: { marginLeft: '2px', border: 'none', background: 'transparent', cursor: 'pointer', color: C.muted, fontSize: '12px', padding: '0 2px', lineHeight: 1 },
        }, open ? '\u25be' : '\u25b8')),
        open ? h('div', { style: { padding: '7px 9px', display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '190px' } },
          sys ? h('div', { style: { color: C.muted } }, 'mem ' + sys.mem_load + '% \u00b7 disk ' + Math.round(sys.disk_c_free_mb / 1024) + ' GB') : null,
          (snap.top || []).slice(0, 3).map(function (p, i) {
            return h('div', { key: 'f' + i, style: { color: C.dim } }, String(p.name).slice(0, 18) + ' ' + p.cpu + '% ' + Math.round(p.wsKb / 1024) + 'MB')
          }),
          h('div', { style: { color: C.dim } }, '\u03a3 ' + snap.totals.cpu + '% \u00b7 ' + snap.count + ' \u8fdb\u7a0b'))
          : null)
    }

    function apply(pluginCtx) {
      ctx = pluginCtx
      var slots = ctx.get('slots')
      if (slots === undefined) {
        console.error('[perf] slots service unavailable; tab not registered')
        return
      }
      slots.inject('conversation.view', function () {
        return slots.register({
          name: 'conversation.view',
          id: 'perf',
          order: 30,
          label: function () { return '\u6027\u80fd' },
        }, PerfView)
      })
      slots.inject('shell.overlay', function () {
        return slots.register({ name: 'shell.overlay', id: 'perf-float', order: 40 }, PerfFloat)
      })
    }

    exports.apply = apply
    exports.inject = ['timer']
    return module.exports
  },
})
