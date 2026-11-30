# dsh-perf — implementation details

## Before you install

Run the bundled checker first. It is strictly read-only and does **not** require the plugin to be
installed already, so it can be run on a machine that has never seen this package:

    powershell -NoProfile -ExecutionPolicy Bypass -File diagnose.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File diagnose.ps1 -Port <host port>   # also probes the endpoint

Exit codes: `0` environment is suitable, `1` blocking problem (fix it before installing),
`2` usable but degraded.

It verifies, in order: Windows platform; where the host is installed and **its exact version**;
whether that version falls inside this package's `engines.dsh` range; the plugin files including
engine and DLL sizes; whether the profile's `cordis.patch.yml` mounts the plugin at all; whether
`node_modules` resolves the package name; and, when `-Port` is given, whether `GET /perf/diag`
answers.

The most common blocker is the **host version**. This build was verified only on `0.2.2-rc.3`;
the declared range is `>=0.2.0 <0.3.0`, but untested versions are not guaranteed to behave.
If the checker reports that the host is outside the declared range, do not install — upgrade or
downgrade the host first, or wait for a matching plugin release.

## What it answers

- Which process is eating CPU or memory right now, in full detail (PID, parent PID, CPU%, working set, private bytes, handles, threads)?
- For a given turn: how much of the wall time was tools, and how much was model + waiting?
- Is the event loop stalled (p50 / p99 / max, timer drift)?
- What happens when a process runs hot, or when two implementation variants are compared?

## Data layers

1. **Event loop** — `p50 / p99 / max` plus timer drift, sampled in-process (`perf_hooks`). Check
   this before CPU%.
2. **Host** — process CPU (logical-core and host-normalized), RSS / heap, machine CPU and memory,
   disk C, handle count.
3. **Process and system level** — a FLC-written engine (`engine\perfcore.exe`) enumerates every
   process through the Win32 API (`CreateToolhelp32Snapshot` + `GetProcessTimes` + `psapi` +
   `GetSystemTimes`) and rewrites `tmp\process-snapshot.json`. The configured interval
   (`engineIntervalMs`, default `500`) is a lower bound, not the achieved rate: one round measures
   about **1.2 s**, of which the process scan is only `scan_ms` 1–16 ms and the rest goes to the
   hardware snapshot. Around 190 processes are enumerated per round.
4. **Attribution** — per turn `wallMs = toolMs + modelMs`; per tool `count / total / avg / p50 /
   p90 / p99 / max / errors`.

## Three entry points, one set of numbers

- **Bottom status bar** — `client.js` declares `dsh.client` and registers one `shell.bottom`
  component (about 11 KB). It polls `GET /perf/snapshot?topN=1&slowN=1&turnWindow=1` every 3 s and
  renders `ds`, `main-thread`, `mem`, `el p99`, `tools`, `machine`, `pwr`, a `check update` button
  and a `panel` link. It carries no session binding and does not depend on the panel HTML.
- **Self-hosted panel** — `GET /perf/panel` returns `ui/panel.html` straight from the host, so it is
  independent of the host front-end module system: KPI cards, trend charts, process table, turn
  breakdown, tool ranking, slow events, alerts and the diagnosis text. The HTML is cached in memory
  for 60 s.
- **Agent tools and HTTP** — 13 `perf_*` tools (`perf_snapshot`, `perf_series`, `perf_slow`,
  `perf_turns`, `perf_procs`, `perf_trace`, `perf_compare`, `perf_mark`, `perf_reset`, `perf_logs`,
  `perf_alerts`). Scripts reach the same values over HTTP.

## HTTP transport

`GET /perf/<endpoint>?key=value` (values are coerced to numbers / booleans) and
`POST /perf/<endpoint>` with a JSON body behave identically. `POST` also accepts an `rpcId`
envelope. `HEAD` answers headers only. Any other method returns `405`.

| Endpoint | Purpose |
|---|---|
| `snapshot` `series` `turns` `slow` `procs` `trace` `compare` | same names as the tools |
| `marks` / `mark` | read / write performance marks |
| `logs` / `alerts` | same as `perf_logs` / `perf_alerts` |
| `reset` / `self` / `debug` | reset statistics / collector self-cost / internal state and config |
| `autolog` | automatic-logging switch and file count |
| `update` | npm version check; `force=true` bypasses the 30 min cache, `mode=preview&version=X` checks whether a release fits the running host |
| `diag` | diagnosis report; `?format=text` returns plain text |
| `panel` | the self-hosted HTML page (not JSON) |

An unknown endpoint returns `BAD_ENDPOINT`. Endpoint handlers are wrapped so that an exception can
never propagate into the host web server.

### Endpoint guard (`lib/http-guard.js`)

Two gates run before any handler:

1. **Loopback only** — `req.socket.remoteAddress` must be `127.0.0.1`, `::1` or `::ffff:127.0.0.1`;
   anything else gets `403 NOT_LOOPBACK`. This matters as soon as the host is started with a
   non-loopback bind address.
2. **Side-effecting endpoints must be same-origin** — `reset` `autolog` `trace` `compare` `mark`
   `update` `diag` `procs`. The list is decided by "would a cross-site trigger leave a trace", not by
   name: `diag` writes `tmp\诊断报告.txt`, `procs` spawns the sampling engine when the snapshot is old.
   Rejected: `Sec-Fetch-Site: cross-site` (external site) and `same-site` (same site, different
   origin — any other port on the loopback address, which covers local dev servers and local tool
   UIs, and is exactly the shape an `<img>` from such a page carries); with no `Sec-Fetch-*` header
   the `Origin` / `Referer` host must match `Host`; and `Host` itself must be a loopback name whose
   port equals the socket's `localPort`, which kills DNS rebinding (a forged `Host` plus a matching
   forged `Origin` used to pass). Requests carrying none of those headers (curl, `diagnose.ps1`, agent
   tooling) pass, so documented one-liners keep working.
3. **This is CSRF hardening, not access control** — any local process can still call every endpoint.
   What it stops is a web page clearing statistics or turning on disk logging with one `<img>`.

Without gate 2 any web page could clear the statistics or enable disk logging with a single
`<img src="http://127.0.0.1:PORT/perf/reset">`. Rejections are counted per reason (fixed enum, so a
client cannot grow the map with crafted headers) and exposed as `security` in `GET /perf/diag`.
`scripts/guard-live.mjs` mounts the real route on a stub context and asserts both the blocked and the
allowed cases.

Two related rules came out of the same review: `trace.out` and `compare.files` only accept paths
inside `tmp\logs-manual` (they used to take any absolute path, which made the endpoint an
arbitrary-write and arbitrary-read oracle), and `/perf/logs` stops reading after a 4 MB budget per
query (it used to `readFileSync` every candidate file synchronously on the host event loop — one
20 MB log meant 537 ms of frozen UI). Because that read still costs real time, `logs` is listed in
`COSTLY_ENDPOINTS` and goes through the same same-origin gate as the write endpoints.

Note on `Host`: the header is normalised through `new URL()` before being compared with `Origin` /
`Referer`, otherwise `Host: LOCALHOST:4608` or a trailing dot would read as cross-origin. Behind a
reverse proxy or SSH tunnel the `Host` port no longer equals `socket.localPort`, so side-effecting
endpoints answer 403 by design; `security.recent` in `/perf/diag` records it as `untrusted-host`.

## Leak detection (`lib/leakdetect.js`)

`perf_leaks` answers "is this process actually leaking" with numbers instead of eyeballing a chart:

- **least-squares slope** normalised to per-minute (MB/min for RSS, handles/min),
- **R²** so a sawtooth (GC, engine recycling, sampling jitter) is not mistaken for a leak,
- **minimum sample size** (6 points and 120 s) so a single bump cannot trigger it,
- **time to limit** extrapolated from the current slope.

Targets: `self` (the host, using the in-process sampling ring) or any process by name/pid (using a
30-minute ring of per-process working set and handle counts recorded on each `perf_procs` snapshot).

Why this exists: the 2026-12-01 engine leak was invisible on a chart for the first hour (+1.7 handles/s,
+3 MB/min) and had to be measured by hand with `Get-Process` over half an hour. The same numbers now come
out of `perf_leaks` directly, and `scripts/handle-probe.ps1` splits a handle leak by object type
(`Mutant` / `File` / `Event` / …) when the slope says handles are the problem.

## Engine lifecycle (P0-1 / P0-2 / P0-4)



Three things now happen around the sampling engine, all decided in `lib/engine-health.js` and
`lib/winring0.js` so they can be tested offline:

1. **Auto-log settlement is independent of engine freshness.** `pidsToSettle()` decides which recorded
   segments are due; a stale or missing snapshot no longer skips settlement (that bug lost the very
   data worth keeping at the moment the engine died).
2. **Two separate drifts, one fixed.** The 4.7-hour run showed handles 253 → 28,848 and RSS
   27.7 MB → 375.7 MB. They turned out to be **different problems**, not one:

   - **Handles — fixed in 0.2.4.** `gpu_init()` ran on every loop iteration; the discrete-GPU memory
     counter fails to initialise on this machine, and the failure path returned without calling
     `PdhCloseQuery`. Each round therefore leaked one PDH query plus its kernel objects (observed as
     `Mutant` growing in lockstep with an unnamed type, 1.7/s). Fix: a `g_gputried` guard plus
     `PdhCloseQuery` on the failure path. Measured 0.05 handles/s afterwards.
   - **RSS — still open.** No allocation site identified yet. Do not treat it as a side effect of the
     handle bug; it was never explained by it.

   `0.2.3` added **resource recycling** as a backstop: when the engine's own RSS reaches 600 MB or its
   handle count reaches 8000, the watchdog kills and respawns it (`engineWatchdog.recycleCount`,
   `stale` for the 1–3 s gap). Judge trends with `perf_leaks`, never with a single reading.
3. **WinRing0 service cleanup.** With an elevated host, LibreHardwareMonitor drops `perfcore.sys` and
   registers a kernel service (`R0perfcore`); it is not unloaded on exit, leaving a zombie service
   entry behind. On plugin unload (and on `process.on('exit')` as a fallback) the plugin runs
   `sc stop` + `sc delete` for `R0perfcore` and the historical `R0perfcore-admin`. It only does so
   when this session actually started the engine, so it never touches someone else's service with the
   same name. The result lands in `ring0Cleanup` in `/perf/diag`.

   Deleting a kernel service needs administrator rights: on a non-elevated host `sc stop` / `sc delete`
   fail with access denied (exit code 5), nothing is removed, and `ring0Cleanup.result.failed` shows
   both outputs separately (`stopOut` / `deleteOut`). A service that was already stopped answers 1062
   and is still deleted — it is recorded under `alreadyStopped` rather than silently ignored.
   Killing the host from Task Manager bypasses `process.on('exit')`, so a hard kill can still leave the
   service behind; the manual `sc.exe delete` fallback in the README covers that case.

## Scenario workflow

1. `perf_trace { match: "python", label: "A-8bit", durationSec: 30 }` while variant A runs.
2. Switch to variant B, run `perf_trace` again with `label: "B-fp16"`.
3. `perf_compare { labels: ["A-8bit", "B-fp16"] }` for a side-by-side table with deltas.

Traces land in `tmp\logs-manual\`. The compare step groups rows by PID and picks the **main
instance by highest `cpuMax`** (memory peak only breaks ties), because a single process name can
cover four or five OS processes; up to three further instances are reported separately.

## Automatic logs

**Off by default.** `autoLogEnabled` must be set to `true` in the plugin config and the host
restarted; the runtime switch (`POST /perf/autolog?enabled=true|false`, implemented as the flag file
`tmp\auto-log.off`) only has an effect once the config allows logging — a `false` config always
wins, and the endpoint reports `configEnabled: false`.

When enabled, any process exceeding `autoLogCpuPct` (60% of one logical core) or `autoLogMemMb`
(2000 MB) starts a segment; a segment closes after `autoLogHoldSec` (20 s) below the threshold or
`autoLogDurationSec` (300 s) in total, whichever comes first. Files are **one per day per process**:
`tmp\logs-auto\auto-<yyyyMMdd>-<process>-pid<PID>.csv` (appended, header written once). Before
writing, the plugin checks whether that PID is already being recorded by an explicit `perf_trace`;
if so it stands down to avoid duplicate data.

## Alerts

Two kinds exist:

- `log-size-file` — a single automatic-log file exceeds `autoLogFileWarnMb` (8 MB). Warning only;
  writing continues.
- `el-p99` — the in-process event loop p99 reached `warnElP99Ms` (default 200 ms; `0` disables).

Each kind is deduplicated for 30 minutes. Alerts live in an in-memory ring and are appended to
`tmp\alerts.jsonl`; `perf_alerts` reads both.

## Diagnosis

One source, three forms: `GET /perf/diag` (JSON, including `versionGate`, `deps`, `attribution`,
`gaps`), `GET /perf/diag?format=text`, and `tmp\诊断报告.txt` (written at startup and on each query,
throttled to once per 30 s). `eventProbe` keeps the **last 10** `tool/call` / `tool/result` events as
a ring buffer — it is the first place to look when event counts rise but attribution does not.

## Retention and layout

```
<plugin>\engine\perfcore.exe          sampling engine (FLC)
<plugin>\engine\HwBridge.dll          hardware bridge (native DLL, must sit next to the exe)
<plugin>\tmp\process-snapshot.json    live snapshot, rewritten every round (~1.2 s)
<plugin>\tmp\resident-mode.flag       present = engine samples continuously
<plugin>\tmp\sample-interval-ms.txt   configured sampling interval in milliseconds
<plugin>\tmp\logs-manual\             explicit traces (CSV or JSONL, one file per trace)
<plugin>\tmp\logs-auto\               threshold-triggered traces (CSV, one file per process per day)
<plugin>\tmp\alerts.jsonl             alert history
<plugin>\tmp\update-check.json        cached npm version check (30 min)
<plugin>\tmp\诊断报告.txt              human-readable diagnosis
```

Files and directories under `tmp\logs-*` older than `retentionDays` (default **7 days**) are deleted
automatically.

## Engine timing and cost

- The configured `engineIntervalMs` (500) is not the achieved cadence; the hardware snapshot
  dominates, so a round measures about 1.2 s. Lowering the value does not proportionally raise the
  rate.
- Engine self-cost measures around **1.2% of one logical core**.
- The engine starts at roughly 28 MB resident and its footprint grows over a long run — a known
  issue of the current build; restarting DSH returns it to the starting point.

## Limits

- Event-loop numbers cover the last sampling period only, not uptime.
- `modelMs` is a difference (wall minus tools) and includes queueing and retries.
- Disk IO, network throughput and FPS are not sampled: they would require child processes or driver
  interfaces that pollute the measurement.
- Sampling granularity is about 1.2 s, so shorter spikes are invisible; `perf_trace` cannot catch
  them either.
- Several processes can share one name. The main instance is guessed by highest `cpuMax`, the
  others are reported separately (up to three).
- CPU temperature / clock / package power need Ring0 (WinRing0 + MSR) and therefore an elevated
  process. The engine inherits the token of whatever starts it, so the supported way is to **start
  DSH elevated** (Windows shortcut → Properties → Compatibility → "Run this program as an
  administrator"). Swapping the engine binary does not help: the privilege lives on the host
  process, not on the sampler. When only the plain build runs, `cpu_temp` / `cpu_clock` /
  `cpu_pwr` read 0 **and `sys_pwr` excludes the CPU** (LibreHardwareMonitor only sums what it can
  read) — measured: CPU pinned at 100% changes `sys_pwr` by 0 W. Check `hw.power.complete` before
  treating `sys_pwr` as a whole-machine figure.
- A stale kernel-driver service `R0perfcore-admin` can be left behind by an older build. It points
  at a deleted directory and can be removed with `sc.exe delete R0perfcore-admin`.
- Token accounting belongs to the billing plugin, not here.
