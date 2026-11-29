#!/usr/bin/env node
/**
 * dsh-perf / scripts/demo-load.mjs -- 可控负载生成器（给 live-test.mjs / 手工 perf_trace 用）。
 *
 * 为什么需要它：要证明「逻辑核% 能超过 100」和「trace 分得清忙等与睡眠」，
 * 得有一份行为已知、时长可控的进程。
 *
 * Usage:
 *   node scripts/demo-load.mjs cpu 4000      # 单线程忙等 4 秒（应 ≈ 100%）
 *   node scripts/demo-load.mjs cpu4 4000     # 4 条 worker 忙等（应 ≈ 400%，实测上限 = 逻辑处理器数）
 *   node scripts/demo-load.mjs sleep 4000    # 只挂定时器，不吃 CPU（应 ≈ 0~5%）
 *   node scripts/demo-load.mjs alloc 4000    # 持续分配 8MB 缓冲，看 RSS 上升
 *
 * 全部按「到点自退」设计，不留后台进程。
 */
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads'

const mode = String(process.argv[2] || 'cpu')
const ms = Math.max(200, Number(process.argv[3]) || 2000)

/** 忙等：不 sleep，把一个逻辑处理器压到 100%。 */
function spin(untilMs) {
  let x = 0
  while (Date.now() < untilMs) {
    // 做点不会被优化掉的浮点运算
    x += Math.sqrt(x + 1) * 0.5
    if (x > 1e12) x = 0
  }
  return x
}

if (!isMainThread) {
  // worker：只负责把一段时间烧掉
  spin(Date.now() + workerData.ms)
  parentPort.postMessage('done')
} else {
  const stopAt = Date.now() + ms
  if (mode === 'cpu') {
    spin(stopAt)
  } else if (mode === 'cpu4') {
    // 4 条 worker 同时烧 —— 进程级 CPU 应接近 400%（逻辑核口径）
    // 主线程自己不烧，只等 worker 退出，这样统计出来的占用全部来自 worker
    const workers = []
    for (let i = 0; i < 4; i += 1) {
      workers.push(new Worker(new URL(import.meta.url), { workerData: { ms } }))
    }
    await Promise.all(workers.map((w) => new Promise((resolve) => w.on('exit', resolve))))
  } else if (mode === 'sleep') {
    // 只排定时器：CPU 接近 0，但墙钟一样长，用来对照
    await new Promise((resolve) => {
      const timer = setInterval(() => { /* tick */ }, 50)
      setTimeout(() => { clearInterval(timer); resolve() }, ms)
    })
  } else if (mode === 'alloc') {
    // 每 100ms 分配 8MB，RSS 应稳步上升
    const held = []
    while (Date.now() < stopAt) {
      held.push(Buffer.alloc(8 * 1024 * 1024, 1))
      if (held.length > 64) held.shift()
      const t = Date.now()
      while (Date.now() - t < 100) { /* 空转等待 */ }
    }
  } else {
    console.error('未知模式：' + mode + '（可用 cpu / cpu4 / sleep / alloc）')
    process.exit(2)
  }
  console.log('demo-load done: mode=' + mode + ' ms=' + ms + ' pid=' + process.pid)
}
