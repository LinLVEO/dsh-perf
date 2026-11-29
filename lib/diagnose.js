// @ts-check
/**
 * dsh-perf / diagnose.js —— 把「为什么不适配」写成人和机器都能读的东西。
 *
 * 存在理由（2026-11-30 用户要求）：不适配的人看到的往往只是「插件没反应」，
 * 而真正的原因（宿主版本不在范围 / 某个 service 不存在 / 面板文件缺失 /
 * 引擎被隔离 / patch 被重置）散落在几十层调用里，没人愿意去翻。
 *
 * 这里只做两件事：把异常压成一行可读文本、把结论落成一份纯中文报告文件。
 * 报告**不允许抛异常** —— 诊断设施自己不能成为新的故障源。
 */
import fs from 'node:fs'

/** 把异常压成一行：message + 前两帧堆栈（够定位，不满屏）。 */
export function describeError(error) {
  if (error === null || error === undefined) return '未知错误（error 为空）'
  if (typeof error === 'string') return error
  const msg = error.message ? String(error.message) : String(error)
  let where = ''
  if (typeof error.stack === 'string') {
    const frames = error.stack.split('\n').slice(1, 3).map((s) => s.trim()).filter((s) => s !== '')
    if (frames.length > 0) where = '  ←  ' + frames.join(' | ')
  }
  return msg + where
}

/**
 * 写诊断报告（覆盖写）。
 * @param {string} file 目标文件
 * @param {string[]} lines 已经排好序的行
 * @returns {{ ok: boolean, file: string, bytes: number, error?: string }}
 */
export function writeReport(file, lines) {
  try {
    const text = lines.join('\n') + '\n'
    fs.writeFileSync(file, text, 'utf8')
    return { ok: true, file, bytes: Buffer.byteLength(text, 'utf8') }
  } catch (error) {
    return { ok: false, file, bytes: 0, error: describeError(error) }
  }
}

/** 一行「✓ / ✗ / ?」加说明，报告里统一用这个格式。 */
export function mark(ok) {
  if (ok === true) return '✓'
  if (ok === false) return '✗'
  return '?'
}
