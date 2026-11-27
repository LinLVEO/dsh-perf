# Performance probe (dsh-perf)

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
<plugin>\engine\perfcore-admin.exe    elevated build (optional, for CPU temperature/power)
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
  Without it those three fields read 0 while GPU temperature, GPU power and estimated total power still work.
- Token accounting belongs to the billing plugin, not here.
