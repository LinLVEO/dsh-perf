# Performance probe (dsh-perf)

## Before you install

Run the bundled checker first. It is strictly read-only and does **not** require the plugin to be
installed already, so it can be run on a machine that has never seen this package:

    powershell -NoProfile -ExecutionPolicy Bypass -File 诊断.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File 诊断.ps1 -Port <host port>   # also probes the endpoint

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

After installation the plugin emits the same diagnosis in two forms, from one source:
`GET /perf/diag` returns machine-readable JSON, `GET /perf/diag?format=text` returns the
human-readable text over HTTP, and `tmp\诊断报告.txt` is the human-readable file on disk
(written at startup and on every `/perf/diag` query, throttled to once per 30 s).

## What it answers

- Which process is eating CPU or memory right now, in full detail (PID, parent PID, CPU%, working set, private bytes, handles, threads)?
- For a given turn: how much of the wall time was tools, and how much was model + waiting?
- Is the event loop stalled (p50 / p99 / max, timer drift)?
- What happens when a process runs hot, or when two implementation variants are compared?

## Data layers

1. **Event loop**: `p50 / p99 / max` plus timer drift. Check this before CPU%.
2. **Host**: process CPU (single-core and host-normalized), RSS / heap, host CPU and memory, disk C, handle count.
3. **Process level**: a FLC-written engine (`engine\perfcore.exe`) enumerates every process through the Win32 API (toolheap32 + psapi + GetProcessTimes) and writes `tmp\process-snapshot.json` every 500 ms.
4. **Attribution**: per turn `wallMs = toolMs + modelMs`; per tool `count / total / avg / p50 / p90 / p99 / max / errors`.

## Three entry points, one set of numbers

- **Session tab "performance"**: KPI cards, sparklines, host line, full process table (filter by name or PID, sort by any column), turn breakdown, tool ranking, slow events.
- **Floating panel** (toggle in the tab header): compact readout, draggable, remembers its position.
- **Agent tools**: `perf_snapshot`, `perf_series`, `perf_slow`, `perf_turns`, `perf_procs`, `perf_trace`, `perf_compare`, `perf_mark`, `perf_reset`. Scripts can call `POST /perf/<endpoint>` for the same data.

## Scenario workflow

1. `perf_trace { match: "python", label: "A-8bit", durationSec: 30 }` while variant A runs.
2. Switch to variant B, run `perf_trace` again with `label: "B-fp16"`.
3. `perf_compare { labels: ["A-8bit", "B-fp16"] }` for a side-by-side table with deltas.

Traces land in `tmp\logs-manual\`. The compare step groups rows by PID and aligns on the main instance
(largest memory peak) because a process name can cover four or five OS processes.

## Automatic logs

When any process exceeds the CPU or memory threshold, the plugin writes a CSV by itself to `tmp\logs-auto\`
(named `auto-<timestamp>-<process>-pid<PID>-<trigger>.csv`). Before writing, it checks whether that PID is
already being recorded by an explicit `perf_trace`; if so it stands down to avoid duplicate data.
Thresholds and segment length are configurable (`autoLogCpuPct`, `autoLogMemMb`, `autoLogHoldSec`, `autoLogDurationSec`).

## Retention and layout

```
<plugin>\engine\perfcore.exe          sampling engine (FLC)
<plugin>\engine\HwBridge.dll          hardware bridge (native DLL, must sit next to the exe)
<plugin>\engine\perfcore-admin.exe    legacy elevated build (kept in the package, no longer used:
                                      switching binaries never changed Ring0 access)
<plugin>\tmp\process-snapshot.json    live snapshot, overwritten every sample interval
<plugin>\tmp\resident-mode.flag       present = engine samples continuously
<plugin>\tmp\sample-interval-ms.txt   sampling interval in milliseconds
<plugin>\tmp\logs-manual\             explicit traces
<plugin>\tmp\logs-auto\               threshold-triggered traces
```

Files older than `retentionDays` (default **7 days**) are deleted automatically on load and every 6 hours.

## Limits

- Event-loop numbers cover the last sampling period only, not uptime.
- `modelMs` is a difference (wall minus tools) and includes queueing and retries.
- Disk IO, GPU load and network throughput are not sampled: they would require child processes or driver
  interfaces that pollute the measurement.
- CPU temperature / clock / package power need Ring0 (WinRing0 + MSR) and therefore an elevated process.
  The engine inherits the token of whatever starts it, so the supported way is to **start DSH elevated**
  (Windows shortcut → Properties → Compatibility → "Run this program as an administrator").
  Swapping the engine binary does not help: the privilege lives on the host process, not on the sampler.
  When only the plain build runs, `cpu_temp` / `cpu_clock` / `cpu_pwr` read 0 **and `sys_pwr` excludes
  the CPU** (LibreHardwareMonitor only sums what it can read) — measured: CPU pinned at 100% changes
  `sys_pwr` by 0 W. Check `hw.power.complete` before treating `sys_pwr` as a whole-machine figure.
- Token accounting belongs to the billing plugin, not here.
