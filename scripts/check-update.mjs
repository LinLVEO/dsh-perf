#!/usr/bin/env node
/**
 * dsh-perf / scripts/check-update.mjs -- 手动跑一次更新检查。
 *
 * 复用 host.js 里**同一份** checkUpdate()（不是复制品），所以这里跑通就等于
 * `/perf/update` 端点跑通 —— 不用重启 dsh web 也能验证。
 *
 * Usage:
 *   node scripts/check-update.mjs            # 走 30 分钟缓存（有缓存就秒回）
 *   node scripts/check-update.mjs --force    # 强制打 registry
 *   node scripts/check-update.mjs --quiet    # 只打印一行结论
 * Exit: 0 = 检查成功（无论有没有新版），1 = 检查失败（离线 / registry 不通）
 */
import { checkUpdate } from '../host.js'

const force = process.argv.includes('--force')
const quiet = process.argv.includes('--quiet')
const value = await checkUpdate({ force })

if (quiet) {
  console.log(value.ok
    ? 'current=' + value.current + ' latest=' + value.latest + ' hasUpdate=' + value.hasUpdate
    : 'check failed: ' + value.error)
} else {
  console.log(JSON.stringify(value, null, 2))
}
process.exit(value.ok ? 0 : 1)
