/**
 * dsh-perf client half -- ONE bottom status bar. Nothing else.
 *
 * 为什么这么小（2026-11-29 定）：DSH 里任何 UI 都逃不开 client 模块加载，
 * 页签那套（conversation.view + 浮窗 + 46KB 面板）一换宿主版本就整块消失。
 * 「退而求其次」= 只占 `shell.bottom` 一行，宿主侧的契约原文：
 *
 *   "Full-width bottom content below all three columns. Its rendered height
 *    reduces the columns' available height; empty content reserves no space.
 *    The occupant owns its height, visibility, and controls. It receives no
 *    Session binding and remains mounted across main-panel navigation."
 *
 * 所以这行条：不绑会话、跨主面板常驻、自己管高度、空内容不占位。
 * 数据全部来自本插件自己的 GET /perf/snapshot（同源 fetch），
 * 这一层即使整个加载失败，也**不影响**后端工具与端点。
 *
 * 完整数据在 /perf/panel（自托管静态页，不经过 DSH 前端）。
 * 整个文件保持 ASCII：避免任何编码差异把中文渲染成乱码。
 */
window.__ModuleLoader__.load({
  // ⚠️ 模块 id 必须等于 package.json 的 name（宿主按 manifest name 建图 entry）
  id: '@linlveo/dsh-perf',
  factory(require) {
    /**
     * 前端自报版本（与 package.json 的 version 对齐，selftest 会校验）。
     * 这行 console 是本插件前端**唯一**的加载证据：
     * 打开 DevTools 看到 `[dsh-perf] client loaded` = 模块进图且执行了；
     * 看不到 = 前端没加载（宿主 boot 清单里没有本插件，或加载失败）。
     */
    const CLIENT_VERSION = '0.2.2'
    console.log('[dsh-perf] client loaded v' + CLIENT_VERSION + ' · slot=shell.bottom')
    const React = require('react')
    const h = React.createElement

    const POLL_MS = 3000

    const S = {
      root: {
        display: 'flex',
        alignItems: 'center',
        gap: '14px',
        padding: '3px 12px',
        minHeight: '24px',
        boxSizing: 'border-box',
        borderTop: '0.5px solid var(--dsw-alias-border-l3)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '11.5px',
        lineHeight: '18px',
        fontVariantNumeric: 'tabular-nums',
        overflow: 'hidden',
        whiteSpace: 'nowrap',
      },
      name: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
      hot: { color: 'var(--dsw-alias-state-error-primary)' },
      warn: { color: 'var(--dsw-alias-state-warning-primary, #b7791f)' },
      actOn: {
        color: 'var(--dsw-alias-state-success-primary, #2f855a)',
        border: '0.5px solid var(--dsw-alias-state-success-primary, #2f855a)',
        borderRadius: '8px',
        padding: '0 7px',
        cursor: 'pointer',
        userSelect: 'none',
      },
      live: { color: 'var(--dsw-alias-label-secondary)' },
      link: {
        marginLeft: 'auto',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        textDecoration: 'none',
      },
      act: {
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: '8px',
        padding: '0 7px',
        userSelect: 'none',
      },
      actBusy: {
        color: 'var(--dsw-alias-label-tertiary)',
        border: '0.5px dashed var(--dsw-alias-border-l3)',
        borderRadius: '8px',
        padding: '0 7px',
        userSelect: 'none',
      },
      actHot: {
        color: 'var(--dsw-alias-state-error-primary)',
        border: '0.5px solid var(--dsw-alias-state-error-primary)',
        borderRadius: '8px',
        padding: '0 7px',
        cursor: 'pointer',
        userSelect: 'none',
      },
    }

    function n(value, digits) {
      if (value === undefined || value === null || value === '') return '-'
      const x = Number(value)
      if (!Number.isFinite(x)) return '-'
      return digits ? x.toFixed(digits) : String(Math.round(x))
    }

    function PerfBar() {
      const [snap, setSnap] = React.useState(null)
      const [err, setErr] = React.useState(null)
      // 更新检查：**只手动**。不自动轮询、不在加载时打 registry —— 用户点了才查（2026-11-29 定）
      const [upd, setUpd] = React.useState(null)
      const [checking, setUpChecking] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        let timer = 0
        const tick = async () => {
          try {
            const res = await fetch('/perf/snapshot?topN=1&slowN=1&turnWindow=1', {
              headers: { accept: 'application/json' },
              cache: 'no-store',
            })
            if (!res.ok) throw new Error('HTTP ' + res.status)
            const json = await res.json()
            if (!alive) return
            if (json && json.error) throw new Error(json.error.message || 'endpoint error')
            setSnap(json)
            setErr(null)
          } catch (e) {
            if (alive) setErr(String((e && e.message) || e))
          }
          if (alive) timer = setTimeout(tick, POLL_MS)
        }
        tick()
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
        }
      }, [])

      /**
       * 手动检测更新：用户点了才打 registry，**不做任何后台轮询**。
       * `force=true` 绕过宿主侧 30 分钟缓存 —— 手动点就该是真查。
       * 返回 { ok, current, latest, hasUpdate, upgradeCommand, ... }；
       * 要判定「这版适不适合本机」再带上 mode=preview（面板里用）。
       */
      const checkUpdate = async () => {
        if (checking) return
        setUpChecking(true)
        try {
          const res = await fetch('/perf/update?force=true', {
            headers: { accept: 'application/json' },
            cache: 'no-store',
          })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          const json = await res.json()
          setUpd(json && json.error ? { ok: false, error: json.error.message || 'error' } : json)
        } catch (e) {
          setUpd({ ok: false, error: String((e && e.message) || e) })
        } finally {
          setUpChecking(false)
        }
      }

      /**
       * 提权采集：CPU 温度/频率/功耗走 Ring0，普通权限读不到，
       * 连 sys_pwr 也不含 CPU（实测满载与空闲同值）。
       *
       * 2026-11-30 删除「切换引擎」按钮：权限在宿主进程上，切 perfcore / perfcore-admin
       * 不会改变能不能读 MSR —— 实测宿主以管理员启动时普通 perfcore 也能读到。
       * 恒定策略：以管理员身份启动 DSH；底栏只如实显示 pwr 后面的问号。
       */

      const now = (snap && snap.now) || null
      const fam = (snap && snap.family) || null
      const elp99 = now ? Number(now.elP99) || 0 : 0
      const famCpu = fam === null ? null : Number(fam.cpuCorePct) || 0
      const sysPct = now ? Number(now.sysPct) || 0 : 0
      const memMb = fam !== null && fam.wsMb > 0 ? fam.wsMb : (now ? Number(now.rssMb) || 0 : 0)

      const parts = []
      if (err) {
        parts.push(h('span', { key: 'e', style: S.hot }, 'endpoint unreachable (backend still running)'))
      } else if (now === null) {
        parts.push(h('span', { key: 'w' }, 'warming up'))
      } else {
        parts.push(h('span', {
          key: 'ds',
          style: famCpu !== null && famCpu >= 400 ? S.hot : null,
          title: 'DSH 全部进程合计（' + (fam === null ? '?' : fam.procs) + ' 个进程，Win32 直读）。'
            + '逻辑核口径：100% = 1 条逻辑处理器跑满，本机 16 条上限 1600%。'
            + '这个数才对应用户能感觉到的"机器烫/风扇响"。',
        }, 'ds ' + (famCpu === null ? '-' : n(famCpu, 1)) + '%'))

        parts.push(h('span', {
          key: 'main',
          title: '当前 Node/Electron 主进程的主线程 CPU（process.cpuUsage，逻辑核口径）。'
            + '它远小于左边的 ds 合计是正常的：渲染进程、GPU、utility 进程都不在这个数里。',
        }, 'main-thread ' + n(now.procCorePct, 1) + '%'))

        parts.push(h('span', {
          key: 'mem',
          title: 'DSH 全部进程的工作集合计（Win32 直读）',
        }, 'mem ' + (memMb >= 1024 ? (memMb / 1024).toFixed(1) + 'G' : n(memMb) + 'M')))

        parts.push(h('span', {
          key: 'el',
          style: elp99 >= 200 ? S.hot : null,
          title: '事件循环延迟 p99（本进程）。DSH 卡不卡主要看这个，不看 CPU 占用。',
        }, 'el p99 ' + n(elp99, 1) + 'ms'))

        parts.push(h('span', {
          key: 'tool',
          style: Number(snap.toolErrorTotal) > 0 ? S.hot : null,
          title: '本会话工具调用数 / 其中失败数',
        }, 'tools ' + n(snap.toolTotal) + '/' + n(snap.toolErrorTotal)))

        parts.push(h('span', {
          key: 'machine',
          style: sysPct >= 80 ? S.hot : null,
          title: '全机 CPU 占用（16 条逻辑核合计），与任务管理器「CPU」列同口径',
        }, 'machine ' + n(sysPct, 1) + '%'))

        // 功耗：sys 那个数在不提权时**不含 CPU**，所以补个 "?" 提醒
        const pw = fam && fam.power ? fam.power : null
        if (pw !== null) {
          parts.push(h('span', {
            key: 'pwr',
            style: pw.complete ? null : S.warn,
            title: pw.complete
              ? '功耗：GPU ' + pw.gpuW + 'W / CPU ' + pw.cpuW + 'W / 整机 ' + pw.sysW + 'W（已提权，含 CPU）'
              : '整机 ' + pw.sysW + 'W 不含 CPU（CPU 功耗需 Ring0）。以管理员身份启动 DSH 后才是完整值',
          }, 'pwr ' + pw.sysW + 'W' + (pw.complete ? '' : '?')))
        }
      }

      const updLabel = checking
        ? 'checking...'
        : upd === null
          ? 'check update'
          : upd.ok === false
            ? 'check failed'
            : upd.hasUpdate
              ? 'v' + upd.latest + ' available'
              : 'up to date'
      const updStyle = checking
        ? S.actBusy
        : (upd !== null && upd.ok !== false && upd.hasUpdate ? S.actHot : S.act)
      const updTitle = upd === null
        ? '点一下才查（不自动检测）：向 npm registry 查一次 ' + '@linlveo/dsh-perf' + ' 的最新版本'
        : upd.ok === false
          ? '检查失败：' + (upd.error || '未知原因（离线 / registry 不通）') + '\n插件本体不受影响'
          : '当前 ' + upd.current + '，最新 ' + upd.latest
            + (upd.hasUpdate ? '\n升级：' + (upd.upgradeCommand || ('dsh plugin add @linlveo/dsh-perf@' + upd.latest)) : '\n已是最新')

      return h('div', { style: S.root, 'data-dsh-perf-bar': true },
        h('span', { key: 'name', style: S.name }, 'dsh-perf'),
        parts,
        h('span', {
          key: 'upd',
          role: 'button',
          style: updStyle,
          title: updTitle,
          onClick: checking ? undefined : checkUpdate,
        }, updLabel),
        h('a', {
          key: 'panel',
          style: S.link,
          href: '/perf/panel',
          target: '_blank',
          rel: 'noreferrer',
          title: 'open the full panel (self-hosted page)',
        }, 'panel'),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('shell.bottom', () => ctx.slots.register(
          { name: 'shell.bottom', id: 'dsh-perf', order: 20 },
          PerfBar,
        ))
      },
    }
  },
})
