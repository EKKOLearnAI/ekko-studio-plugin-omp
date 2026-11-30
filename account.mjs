import { access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { childEnvironment } from './engine.mjs'
import { readCliJson } from './sdk/harness/agent-account.mjs'

export function accountEnvironment(directory) {
  return {
    HOME: dirname(directory), USERPROFILE: dirname(directory), PI_CODING_AGENT_DIR: directory,
    OMP_PROFILE: 'default', PI_PROFILE: 'default', PI_CONFIG_DIR: '.omp', PI_AUTH_NO_BORROW: '1',
    OMP_AUTH_BROKER_URL: '', OMP_AUTH_BROKER_TOKEN: '',
  }
}

export async function hasAccountStore(directory) {
  try { await access(join(directory, 'agent.db')); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

export async function ompAccounts(executable, directory, signal) {
  if (!await hasAccountStore(directory)) return []
  const result = await readCliJson(executable, ['usage', 'accounts', '--json', '--no-extensions'], { ...childEnvironment(directory), ...accountEnvironment(directory) }, signal)
  return Array.isArray(result.accounts) ? result.accounts : []
}

export function parseOmpQuota(result) {
  const windows = []
  const balances = []
  for (const [index, report] of (result.reports || []).entries()) {
    const account = report.metadata?.email || report.metadata?.accountId || String(index + 1)
    const prefix = report.provider + ' · ' + account
    for (const limit of report.limits || []) {
      const amount = limit.amount || {}
      let fraction = amount.usedFraction
      if (!Number.isFinite(fraction) && Number.isFinite(amount.used) && amount.limit > 0) fraction = amount.used / amount.limit
      if (!Number.isFinite(fraction) && amount.unit === 'percent' && Number.isFinite(amount.used)) fraction = amount.used / 100
      if (!Number.isFinite(fraction) && Number.isFinite(amount.remainingFraction)) fraction = 1 - amount.remainingFraction
      if (!Number.isFinite(fraction)) {
        if (Number.isFinite(amount.remaining)) balances.push(prefix + ' · ' + amount.remaining + ' ' + amount.unit)
        continue
      }
      const reset = Number.isFinite(limit.window?.resetsAt) && new Date(limit.window.resetsAt)
      windows.push({
        id: [index, limit.id, windows.length].join('-'), label: prefix + ' · ' + (limit.label || limit.window?.label || limit.id),
        usedPercent: Math.min(100, Math.max(0, fraction * 100)),
        ...(reset && Number.isFinite(reset.getTime()) ? { resetsAt: reset.toISOString() } : {}),
      })
    }
  }
  return { windows, ...(balances.length ? { balanceText: balances.join(' · ') } : {}) }
}

export async function ompQuota(executable, directory, signal) {
  const result = await readCliJson(executable, ['usage', '--json', '--no-extensions'], { ...childEnvironment(directory), ...accountEnvironment(directory) }, signal)
  return parseOmpQuota(result)
}
