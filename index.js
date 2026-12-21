/**
 * Codex external-expert mode with live Codex quota pacing.
 *
 * A root Session can opt in to consulting the `subagent_codex` delegate at
 * decision points. The selection is stored per root Session in a small JSON
 * sidecar. The model-visible policy is evaluated at each prompt assembly and
 * includes the live Codex 5-hour/weekly quota snapshot (used/remaining percent
 * and reset times), read from `codex app-server` via `account/rateLimits/read`.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

async function loadConfigSchema() {
  try {
    const schemastery = await import('@deepseek-ai/schemastery')
    return schemastery.default ?? schemastery
  } catch {
    // A linked local bundle resolves modules from its checkout, not from the
    // profile that owns the DSH runtime packages. Fall back to the profile's
    // own node_modules before giving up on schema-based config validation.
    try {
      const profileDir = process.env.DSH_PROFILE_DIR
        || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', process.env.DSH_PROFILE || 'desktop')
      const requireFromProfile = createRequire(join(profileDir, 'package.json'))
      const schemastery = requireFromProfile('@deepseek-ai/schemastery')
      return schemastery.default ?? schemastery
    } catch {
      return undefined
    }
  }
}

const configSchema = await loadConfigSchema()

const name = 'codex-expert'
const inject = ['agents', 'subagents', 'systemPrompt', 'webServer', 'tools']

const API_PREFIX = '/codex-expert/api'
const STATE_VERSION = 1
const MAX_BODY_BYTES = 4096
const QUOTA_TTL_PROMPT_MS = 30 * 1000
const QUOTA_TTL_UI_MS = 10 * 1000
const QUOTA_STALE_MS = 5 * 60 * 1000
const QUOTA_TIMEOUT_MS = 15 * 1000
const DEFAULT_CONFIG = Object.freeze({
  toolName: 'subagent_codex',
  expertLabel: 'Codex',
  defaultMode: 'advisor',
})

const Config = configSchema?.object
  ? configSchema.object({
      toolName: configSchema.string().default(DEFAULT_CONFIG.toolName).description('The delegation tool that reaches the Codex expert.'),
      expertLabel: configSchema.string().default(DEFAULT_CONFIG.expertLabel).description('Human-readable name of the external expert.'),
      defaultMode: configSchema.string().default(DEFAULT_CONFIG.defaultMode).description('Decision mode used before the user chooses one: advisor or decider.'),
      codexBinary: configSchema.string().description('Optional path to a native Codex CLI executable used to read quota. Omit to resolve the CLI from the profile.'),
    })
  : undefined

/** Normalize raw plugin config; values may arrive unvalidated when Config is unavailable. */
export function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  return {
    toolName: typeof raw.toolName === 'string' && raw.toolName.trim() ? raw.toolName.trim() : DEFAULT_CONFIG.toolName,
    expertLabel: typeof raw.expertLabel === 'string' && raw.expertLabel.trim() ? raw.expertLabel.trim() : DEFAULT_CONFIG.expertLabel,
    defaultMode: raw.defaultMode === 'decider' ? 'decider' : 'advisor',
    codexBinary: typeof raw.codexBinary === 'string' && raw.codexBinary.trim() ? raw.codexBinary.trim() : undefined,
  }
}

/** Resolve the sidecar file under DSH_HOME (or the conventional ~/.dsh). */
export function stateFilePath(env = process.env) {
  const home = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'codex-expert', 'state.json')
}

function emptyState() {
  return { version: STATE_VERSION, sessions: {} }
}

function validSessionId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 512
}

/** Keep only well-formed per-session switch/mode records. */
export function sanitizeState(raw) {
  const state = emptyState()
  if (!raw || raw.version !== STATE_VERSION || !raw.sessions || typeof raw.sessions !== 'object') return state
  for (const [sessionId, record] of Object.entries(raw.sessions)) {
    if (!validSessionId(sessionId) || !record || typeof record !== 'object') continue
    const next = {}
    if (typeof record.enabled === 'boolean') next.enabled = record.enabled
    if (record.mode === 'advisor' || record.mode === 'decider') next.mode = record.mode
    if (Object.keys(next).length > 0) state.sessions[sessionId] = next
  }
  return state
}

function loadState(file, logger) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyState()
    logger?.warn?.(`[codex-expert] could not read state: ${messageOf(error)}`)
    return emptyState()
  }
  try {
    return sanitizeState(JSON.parse(raw))
  } catch (error) {
    logger?.warn?.(`[codex-expert] ignoring invalid state file: ${messageOf(error)}`)
    return emptyState()
  }
}

function persistState(file, state, logger) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8')
    renameSync(temp, file)
    return true
  } catch (error) {
    logger?.warn?.(`[codex-expert] could not save state: ${messageOf(error)}`)
    return false
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function conciseError(error, max = 220) {
  const text = messageOf(error).replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}

// ---------------------------------------------------------------------------
// Codex quota (account/rateLimits/read)
// ---------------------------------------------------------------------------

function normalizeQuotaWindow(value) {
  if (!value || typeof value !== 'object' || value.usedPercent == null) return null
  const used = Number(value.usedPercent)
  if (!Number.isFinite(used)) return null
  const usedPercent = Math.min(100, Math.max(0, Math.round(used)))
  const duration = value.windowDurationMins == null ? null : Number(value.windowDurationMins)
  const resetsAt = value.resetsAt == null ? null : Number(value.resetsAt)
  return {
    usedPercent,
    remainingPercent: 100 - usedPercent,
    windowDurationMins: duration !== null && Number.isFinite(duration) ? duration : null,
    resetsAt: resetsAt !== null && Number.isFinite(resetsAt) ? resetsAt : null,
  }
}

/**
 * Normalize the `account/rateLimits/read` result into the two Codex windows.
 * The primary/secondary windows are identified by duration (300 minutes =
 * 5-hour, 10080 minutes = weekly), falling back to primary/secondary order.
 * `resetsAt` stays in Unix seconds, as Codex reports it.
 */
export function normalizeQuotaResponse(response, fetchedAt = Date.now()) {
  if (!response || typeof response !== 'object') throw new Error('Codex returned an invalid quota response')
  const bucket = response.rateLimitsByLimitId?.codex ?? response.rateLimits
  if (!bucket || typeof bucket !== 'object') throw new Error('Codex quota response did not include a codex bucket')
  const primary = normalizeQuotaWindow(bucket.primary)
  const secondary = normalizeQuotaWindow(bucket.secondary)
  const windows = [primary, secondary].filter(Boolean)
  const fiveHour = windows.find(window => window.windowDurationMins === 300) ?? primary
  const weekly = windows.find(window => window.windowDurationMins === 10080) ?? secondary
  const rawResetCredits = response.rateLimitResetCredits?.availableCount
  const resetCredits = typeof rawResetCredits === 'number' && Number.isFinite(rawResetCredits) ? rawResetCredits : null
  return {
    fetchedAt,
    planType: typeof bucket.planType === 'string' ? bucket.planType : null,
    limitId: typeof bucket.limitId === 'string' ? bucket.limitId : 'codex',
    limitName: typeof bucket.limitName === 'string' ? bucket.limitName : null,
    fiveHour: fiveHour ?? null,
    weekly: weekly ?? null,
    rateLimitReachedType: bucket.rateLimitReachedType ?? null,
    spendControlReached: typeof bucket.spendControlReached === 'boolean' ? bucket.spendControlReached : null,
    resetCredits,
  }
}

function profileRequireAnchors() {
  const anchors = []
  if (process.env.DSH_PROFILE_DIR) anchors.push(join(process.env.DSH_PROFILE_DIR, 'package.json'))
  if (process.env.DSH_HOME) anchors.push(join(process.env.DSH_HOME, 'profiles', process.env.DSH_PROFILE || 'desktop', 'package.json'))
  anchors.push(join(process.cwd(), 'package.json'))
  return anchors
}

const PLATFORM_PACKAGES = {
  win32: { x64: '@openai/codex-win32-x64', arm64: '@openai/codex-win32-arm64' },
  darwin: { x64: '@openai/codex-darwin-x64', arm64: '@openai/codex-darwin-arm64' },
  linux: { x64: '@openai/codex-linux-x64', arm64: '@openai/codex-linux-arm64' },
}

let cachedLaunch

function resolveCodexLaunch(config) {
  if (config.codexBinary) {
    return { command: config.codexBinary, args: ['app-server', '--stdio'], env: { ...process.env } }
  }
  if (cachedLaunch) return cachedLaunch
  const anchors = profileRequireAnchors()
  let codexDir
  for (const anchor of anchors) {
    try {
      codexDir = dirname(createRequire(anchor).resolve('@openai/codex/package.json'))
      break
    } catch {}
  }
  const platformPackage = PLATFORM_PACKAGES[process.platform]?.[process.arch]
  if (platformPackage) {
    const requireAnchors = codexDir ? [...anchors, join(codexDir, 'package.json')] : anchors
    for (const anchor of requireAnchors) {
      let platformDir
      try {
        platformDir = dirname(createRequire(anchor).resolve(platformPackage + '/package.json'))
      } catch {
        continue
      }
      try {
        const vendorDir = join(platformDir, 'vendor')
        for (const target of readdirSync(vendorDir)) {
          const manifest = join(vendorDir, target, 'codex-package.json')
          if (!existsSync(manifest)) continue
          try {
            const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
            if (typeof parsed.entrypoint !== 'string') continue
            const candidate = join(vendorDir, target, parsed.entrypoint)
            if (existsSync(candidate)) {
              cachedLaunch = { command: candidate, args: ['app-server', '--stdio'], env: { ...process.env } }
              return cachedLaunch
            }
          } catch {}
        }
      } catch {}
    }
  }
  if (codexDir) {
    try {
      const manifest = JSON.parse(readFileSync(join(codexDir, 'package.json'), 'utf8'))
      const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.codex
      if (typeof bin === 'string') {
        const binPath = join(codexDir, bin)
        if (existsSync(binPath)) {
          cachedLaunch = {
            command: process.execPath,
            args: [binPath, 'app-server', '--stdio'],
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          }
          return cachedLaunch
        }
      }
    } catch {}
  }
  throw new Error('Codex CLI was not found; enable the Codex subagent plugin or set codexBinary')
}

/** Read the live Codex rate-limit snapshot through `codex app-server --stdio`. */
export async function readCodexQuota(config = {}) {
  const launch = resolveCodexLaunch(config)
  return await new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(launch.command, launch.args, {
        env: launch.env,
        cwd: process.cwd(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }

    let settled = false
    let buffer = ''
    let nextId = 1
    let timer = null
    const pending = new Map()

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer)
      // Closing stdin lets app-server shut down its own child helpers cleanly.
      try { child.stdin.end() } catch {}
      const killTimer = setTimeout(() => {
        try { child.kill() } catch {}
      }, 1000)
      killTimer.unref?.()
      child.once('exit', () => clearTimeout(killTimer))
    }
    const succeed = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    const send = (message) => {
      if (settled) return
      try {
        child.stdin.write(JSON.stringify(message) + '\n')
      } catch (error) {
        fail(error)
      }
    }
    const request = (method, params) => new Promise((res, rej) => {
      const id = `quota_${nextId++}`
      pending.set(id, { resolve: res, reject: rej })
      send({ jsonrpc: '2.0', id, method, params })
    })

    timer = setTimeout(() => fail(new Error('Codex quota read timed out')), QUOTA_TIMEOUT_MS)

    child.on('error', (error) => fail(error))
    child.on('exit', (code) => {
      if (!settled) fail(new Error(`Codex app-server exited before returning quota (code ${String(code)})`))
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (!message || typeof message !== 'object') continue
        if (message.id !== undefined && pending.has(message.id)) {
          const waiter = pending.get(message.id)
          pending.delete(message.id)
          if (message.error) {
            const text = typeof message.error.message === 'string' ? message.error.message : 'Codex app-server error'
            waiter.reject(new Error(text))
          } else {
            waiter.resolve(message.result)
          }
        } else if (message.method !== undefined && message.id !== undefined) {
          // Refuse unknown server-initiated requests instead of hanging.
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not supported by codex-expert quota probe' } })
        }
      }
    })

    ;(async () => {
      try {
        await request('initialize', {
          clientInfo: { name: 'deepseek-harness', title: 'DeepSeek Harness', version: '0.0.1' },
          capabilities: { experimentalApi: false, requestAttestation: false },
        })
        send({ jsonrpc: '2.0', method: 'initialized' })
        const response = await request('account/rateLimits/read', {})
        succeed(normalizeQuotaResponse(response, Date.now()))
      } catch (error) {
        fail(new Error(conciseError(error)))
      }
    })()
  })
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/**
 * Even-pacing metrics for one Codex quota window.
 *
 * - `evenRemaining` is what would remain now if the window's quota were spent
 *   evenly across the whole window: 100 × hoursLeft / totalHours.
 * - `headroom` is remaining% minus that benchmark.
 * - `hourlyBudget` is remaining% / hoursLeft: the sustainable burn per hour
 *   from now until reset.
 * - `paceFactor` is remaining% / evenRemaining (equivalently hourlyBudget /
 *   evenWindowHourly). Above 1× means quota is ahead of even pace and you can
 *   consult somewhat more often; below 1× means behind even pace and you must
 *   consult less often. Sustaining factor × even-window hourly rate ends the
 *   window at 0% remaining at reset.
 */
export function paceWindow(window, fallbackTotalHours, now = Date.now()) {
  if (!window || typeof window.usedPercent !== 'number') return null
  const totalHours = typeof window.windowDurationMins === 'number' && window.windowDurationMins > 0
    ? window.windowDurationMins / 60
    : fallbackTotalHours
  const usedPercent = clamp(Math.round(window.usedPercent), 0, 100)
  const remainingPercent = 100 - usedPercent
  const steadyHourly = 100 / totalHours
  const base = {
    usedPercent,
    remainingPercent,
    totalHours,
    hoursLeft: null,
    evenRemaining: null,
    headroom: null,
    hourlyBudget: null,
    steadyHourly,
    paceFactor: null,
  }
  if (typeof window.resetsAt !== 'number' || !Number.isFinite(window.resetsAt)) return base
  const resetMs = window.resetsAt * 1000 - now
  if (resetMs <= 0) return base
  const hoursLeft = resetMs / 3600000
  const evenRemaining = clamp(100 * hoursLeft / totalHours, 0, 100)
  const hourlyBudget = remainingPercent / hoursLeft
  const paceFactor = evenRemaining > 0 ? remainingPercent / evenRemaining : null
  return {
    ...base,
    hoursLeft,
    evenRemaining,
    headroom: remainingPercent - evenRemaining,
    hourlyBudget,
    paceFactor,
  }
}

/**
 * Derive the overall pacing factor from the live Codex quota snapshot.
 * Both windows contribute; the stricter (lower) factor is binding.
 */
export function quotaPacing(quota, now = Date.now()) {
  if (!quota || !quota.available) {
    return {
      status: quota?.refreshing && !quota?.error ? 'loading' : 'unavailable',
      factor: null,
      binding: null,
      fiveHour: null,
      weekly: null,
    }
  }
  const fiveHour = paceWindow(quota.fiveHour, 5, now)
  const weekly = paceWindow(quota.weekly, 168, now)
  const exhausted = quota.rateLimitReachedType != null
    || quota.spendControlReached === true
    || (quota.fiveHour && quota.fiveHour.usedPercent >= 100)
    || (quota.weekly && quota.weekly.usedPercent >= 100)
  if (exhausted) {
    return { status: 'exhausted', factor: 0, binding: null, fiveHour, weekly }
  }
  if (quota.stale) {
    return { status: 'stale', factor: null, binding: null, fiveHour, weekly }
  }
  if (quota.error) {
    // A recent snapshot is not enough to justify positive pacing advice when
    // the latest refresh failed: keep the last known usage for display, but
    // withhold the pacing factor until a refresh succeeds.
    return { status: 'error', factor: null, binding: null, fiveHour, weekly }
  }
  const resetPassed = [quota.fiveHour, quota.weekly].some(window =>
    typeof window?.resetsAt === 'number' && window.resetsAt * 1000 <= now)
  if (resetPassed) {
    return { status: 'stale', factor: null, binding: null, fiveHour, weekly }
  }
  const candidates = []
  for (const [key, metrics] of [['fiveHour', fiveHour], ['weekly', weekly]]) {
    if (metrics && metrics.paceFactor !== null && Number.isFinite(metrics.paceFactor)) {
      candidates.push({ key, factor: metrics.paceFactor })
    }
  }
  if (candidates.length === 0) {
    return { status: 'unknown', factor: null, binding: null, fiveHour, weekly }
  }
  candidates.sort((a, b) => (a.factor - b.factor) || (a.key === 'weekly' ? -1 : 1))
  return { status: 'ok', factor: candidates[0].factor, binding: candidates[0].key, fiveHour, weekly }
}

function formatDurationEn(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'under 1 minute'
  const totalMinutes = Math.ceil(ms / 60000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  const parts = []
  if (days > 0) parts.push(`${days}d`)
  if (hours > 0) parts.push(`${hours}h`)
  if (days === 0 && minutes > 0) parts.push(`${minutes}m`)
  if (days > 0 && hours === 0 && minutes > 0) parts.push(`${minutes}m`)
  return parts.join(' ') || 'under 1 minute'
}

function formatRate(value) {
  if (!Number.isFinite(value)) return 'n/a'
  return value >= 10 ? value.toFixed(1) : value.toFixed(2)
}

function describeQuotaWindow(window, pacingWindow, now) {
  const remaining = typeof window.remainingPercent === 'number'
    ? window.remainingPercent
    : Math.max(0, 100 - window.usedPercent)
  let text = `${window.usedPercent}% used, ${remaining}% remaining`
  if (typeof window.resetsAt === 'number') {
    const resetMs = window.resetsAt * 1000 - now
    text += resetMs > 0
      ? `; resets in ${formatDurationEn(resetMs)} (at ${new Date(window.resetsAt * 1000).toISOString()})`
      : '; reset time has passed (refresh pending)'
  } else {
    text += '; reset time unknown'
  }
  if (pacingWindow && pacingWindow.hoursLeft !== null) {
    const headroom = pacingWindow.headroom >= 0 ? `+${pacingWindow.headroom.toFixed(1)}` : pacingWindow.headroom.toFixed(1)
    text += `; even-pace remaining now ${pacingWindow.evenRemaining.toFixed(1)}%; headroom ${headroom} pts`
      + `; sustainable hourly budget ${formatRate(pacingWindow.hourlyBudget)}%/h`
      + ` (${pacingWindow.paceFactor === null ? 'n/a' : pacingWindow.paceFactor.toFixed(2) + '×'} the ${formatRate(pacingWindow.steadyHourly)}%/h even-window average)`
  }
  return text
}

function describeQuotaForPolicy(quota, pacing, now) {
  if (!quota || !quota.available) {
    if (quota?.refreshing && !quota.error) return '- Live Codex quota is loading (a snapshot was just requested; it refreshes automatically).'
    const reason = quota?.error ? ` (${quota.error})` : ''
    return `- Live Codex quota is unavailable${reason}.`
  }
  const lines = []
  if (quota.planType) lines.push(`- Plan: ${quota.planType}.`)
  // Only show per-window pacing metrics when the factor is usable. On stale
  // or failed-refresh snapshots, keep the last known usage/reset percentages
  // but do not present positive hourly budgets or pace factors.
  const showMetrics = pacing.status === 'ok' || pacing.status === 'exhausted'
  if (quota.fiveHour) {
    lines.push(`- 5-hour window: ${describeQuotaWindow(quota.fiveHour, showMetrics ? pacing.fiveHour : null, now)}.`)
  }
  if (quota.weekly) {
    lines.push(`- Weekly window: ${describeQuotaWindow(quota.weekly, showMetrics ? pacing.weekly : null, now)}.`)
  }
  if (typeof quota.resetCredits === 'number' && quota.resetCredits > 0) {
    lines.push(`- Rate-limit reset credits available: ${quota.resetCredits}.`)
  }
  if (pacing.status === 'ok') {
    const binding = pacing.binding === 'weekly' ? 'weekly window' : '5-hour window'
    lines.push(`- Overall pacing factor: ${pacing.factor.toFixed(2)}× (binding: ${binding}). This is the sustainable hourly burn relative to that window's even-pace average; the stricter window governs.`)
  } else if (pacing.status === 'exhausted') {
    lines.push('- Overall pacing factor: 0× (quota exhausted or Codex reports a limit).')
  } else if (pacing.status === 'stale') {
    lines.push('- Overall pacing factor unavailable: snapshot is stale or a reset time has passed.')
  } else if (pacing.status === 'error') {
    lines.push('- Overall pacing factor unavailable while the latest refresh has failed; conservative guidance applies until a refresh succeeds.')
  } else if (quota.available) {
    lines.push('- Overall pacing factor unavailable: reset times are missing.')
  }
  if (quota.stale) {
    lines.push(`- Warning: this snapshot is stale (last successful read ${formatDurationEn(quota.ageMs ?? 0)} ago${quota.error ? '; latest refresh failed' : ''}); treat it as approximate.`)
  } else if (quota.error) {
    lines.push(`- Latest quota refresh failed (${quota.error}); the usage percentages above are from the last successful read and are not permission to call more often.`)
  }
  return lines.join('\n')
}

/** Build smooth pacing guidance from the live pacing factor and reset proximity. */
export function pacingGuidance(pacing, quota, now = Date.now()) {
  if (!pacing) return 'The live Codex quota is unavailable. There is no fixed per-task call cap; apply the trigger rules conservatively, avoid marginal calls, and if a call fails with a limit/quota/rate-limit error, stop consulting and report it.'
  if (pacing.status === 'loading') {
    return 'The live quota snapshot is loading. There is no fixed per-task call cap; apply the trigger rules conservatively and, if the decision can wait, rely on the refreshed snapshot that will appear in the next step.'
  }
  if (pacing.status === 'unavailable') {
    return 'The live Codex quota is unavailable. There is no fixed per-task call cap; apply the trigger rules conservatively, avoid marginal calls, and if a call fails with a limit/quota/rate-limit error, stop consulting and report it.'
  }
  if (pacing.status === 'error') {
    return 'The latest quota refresh failed, so the pacing factor is withheld even though the last snapshot may still be recent. The usage percentages above are from the last successful read only; apply the trigger rules conservatively, avoid marginal calls, and do not increase consultations until a refresh succeeds. There is no fixed per-task call cap. If a call fails with a limit/quota/rate-limit error, stop consulting and report it.'
  }
  if (pacing.status === 'stale' || pacing.status === 'unknown') {
    return 'The live quota snapshot is stale or its pacing factor is unavailable. There is no fixed per-task call cap; apply the trigger rules conservatively, avoid marginal calls, and rely on a refreshed snapshot when available. If a call fails with a limit/quota/rate-limit error, stop consulting and report it.'
  }
  if (pacing.status === 'exhausted') {
    return 'Quota is exhausted or Codex reports a limit. Do not call the expert; continue with your own best judgment or tell the user what remains unresolved and when the window resets, and report the limitation.'
  }
  const factor = pacing.factor
  let text
  if (factor < 0.5) {
    text = `The binding window is well below even pace (${factor.toFixed(2)}×): the remaining quota cannot sustain even the even-window average rate. Consult only for a high-value Tier 3 decision or a hard blocker; otherwise proceed on your own best judgment.`
  } else if (factor < 0.9) {
    text = `The binding window is below even pace (${factor.toFixed(2)}×): call the expert less frequently than your even-pace baseline; consult only when the answer can materially change the outcome, and prefer Tier 1–2 unless the decision is high-stakes or irreversible.`
  } else if (factor <= 1.1) {
    text = `The binding window is near even pace (${factor.toFixed(2)}×): keep a steady, sustainable consultation frequency; use the lowest sufficient tier for genuine triggers.`
  } else if (factor < 1.5) {
    text = `The binding window is above even pace (${factor.toFixed(2)}×): you may consult somewhat more often than the even-pace baseline, within this factor; still use the lowest sufficient tier and avoid pointless calls.`
  } else {
    text = `The binding window is well above even pace (${factor.toFixed(2)}×): quota is well ahead of schedule and/or resets soon. Do not hoard it—use the expert for genuine Tier 2–3 triggers, while avoiding pointless consultations.`
  }
  if (quota && quota.available) {
    const windows = [
      { label: '5-hour window', hoursLeft: pacing.fiveHour?.hoursLeft ?? null, metrics: pacing.fiveHour, thresholdHours: 1 },
      { label: 'weekly window', hoursLeft: pacing.weekly?.hoursLeft ?? null, metrics: pacing.weekly, thresholdHours: 24 },
    ]
    for (const { label, metrics, thresholdHours } of windows) {
      if (!metrics || metrics.hoursLeft === null || metrics.hoursLeft <= 0 || metrics.hoursLeft > thresholdHours) continue
      const resetIn = formatDurationEn(metrics.hoursLeft * 3600000)
      if (metrics.paceFactor !== null && metrics.paceFactor >= 1 && metrics.remainingPercent >= 20 && factor >= 0.9) {
        text += ` The ${label} resets in ${resetIn} with quota ahead of schedule; unused quota does not carry over, so do not hoard it—use it on valuable consultations.`
      } else if (metrics.paceFactor !== null && metrics.paceFactor < 1 && metrics.remainingPercent <= 25) {
        text += ` The ${label} resets in ${resetIn}; if a consultation can wait until then, waiting restores the full allowance.`
      }
    }
  }
  return text
}

/**
 * Cache quota snapshots and coalesce refreshes. `readQuota` is injectable so
 * unit tests can supply deterministic snapshots without spawning Codex.
 */
export function createQuotaReader({ readQuota, logger, now = () => Date.now() } = {}) {
  let snapshot = null
  let lastError = null
  let inflight = null
  let disposed = false
  const timers = new Set()

  const staleFor = (at, maxAge) => {
    if (!snapshot) return true
    if (at - snapshot.fetchedAt > maxAge) return true
    return [snapshot.fiveHour, snapshot.weekly].some(window =>
      typeof window?.resetsAt === 'number' && window.resetsAt * 1000 <= at)
  }
  const view = (at = now()) => {
    if (!snapshot) {
      const empty = {
        available: false, stale: false, refreshing: inflight !== null, error: lastError,
        fetchedAt: null, ageMs: null, planType: null, fiveHour: null, weekly: null,
        rateLimitReachedType: null, spendControlReached: null, resetCredits: null,
      }
      return { ...empty, pacing: quotaPacing(empty, at) }
    }
    const ageMs = Math.max(0, at - snapshot.fetchedAt)
    const resetPassed = [snapshot.fiveHour, snapshot.weekly].some(window =>
      typeof window?.resetsAt === 'number' && window.resetsAt * 1000 <= at)
    const current = {
      ...snapshot,
      available: true,
      stale: ageMs > QUOTA_STALE_MS || resetPassed,
      refreshing: inflight !== null,
      error: lastError,
      ageMs,
    }
    return { ...current, pacing: quotaPacing(current, at) }
  }
  const refresh = (force = false, maxAge = QUOTA_TTL_PROMPT_MS) => {
    if (disposed) return Promise.resolve(view())
    if (!force && !staleFor(now(), maxAge)) return Promise.resolve(view())
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const next = await readQuota()
        if (!disposed) {
          snapshot = next
          lastError = null
        }
      } catch (error) {
        if (!disposed) {
          lastError = conciseError(error)
          logger?.warn?.(`[codex-expert] could not read Codex quota: ${lastError}`)
        }
      } finally {
        inflight = null
      }
      return view()
    })()
    return inflight
  }
  const kick = (maxAge = QUOTA_TTL_PROMPT_MS) => {
    if (!disposed && (inflight || staleFor(now(), maxAge))) void refresh(false, maxAge)
  }
  const schedule = (delayMs) => {
    if (disposed) return
    const timer = setTimeout(() => {
      timers.delete(timer)
      void refresh(true)
    }, delayMs)
    timers.add(timer)
  }
  const dispose = () => {
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }
  return { view, refresh, kick, schedule, dispose }
}

// ---------------------------------------------------------------------------
// Model-visible policy
// ---------------------------------------------------------------------------

const MODE_TEXT = {
  advisor: `Current decision mode: ADVISOR (顾问模式). The expert is an independent advisor: its answer is advice, not a command. You own the final decision and its consequences. Give the advice serious weight, especially on high-risk calls, but you may choose a different path when the evidence warrants it; if you do, state the expert's recommendation, your choice, and why in your final response. Never follow advice blindly, and never dismiss it without reason.`,
  decider: `Current decision mode: DECIDER (拍板模式). The expert's verdict is binding. Implement its verdict and next steps faithfully even if you would have chosen differently. You may deviate only if (a) new concrete evidence invalidates a stated key assumption (for example, a verification result contradicts a prediction on which the verdict rests), or (b) the verdict is unclear, self-contradictory, or impossible under the user's explicit constraints. In those cases do not silently substitute your own preference: re-consult once with the new evidence and the original verdict if budget allows; otherwise tell the user what remains unresolved. Record the verdict and any evidence-backed deviation in your final response.`,
}

/** Build the model-visible policy for the root/lead agent of an enabled Session. */
export function buildExpertPolicy(config, mode, quota, now = Date.now()) {
  const cfg = normalizeConfig(config)
  const resolvedMode = mode === 'decider' ? 'decider' : 'advisor'
  const pacing = quota?.pacing && typeof quota.pacing === 'object' ? quota.pacing : quotaPacing(quota, now)
  const status = describeQuotaForPolicy(quota, pacing, now)
  const guidance = pacingGuidance(pacing, quota, now)
  const tool = cfg.toolName
  const expert = cfg.expertLabel

  return `External ${expert} expert is available in this session through the ${tool} tool. Each call starts a fresh one-shot consultant: it receives only the prompt you send (not this conversation) and can run tools in the shared workspace. It cannot receive follow-ups. Consultations consume separate ${expert} quota (5-hour and weekly limits), and expert tool calls cost extra time and tokens, so gather the context yourself first and send a detailed, self-contained brief instead of making the expert rediscover it. Treat the expert as a scarce resource and pace consultations against the live quota below.

${MODE_TEXT[resolvedMode]}

When to consult (call only when at least one trigger genuinely applies):
- Stuck: the same problem has failed two fix attempts, or the same error or wrong direction has repeated twice.
- Decision fork: two or more plausible options differ materially in architecture, interfaces, data, compatibility, or maintenance cost.
- High stakes or hard to reverse: deleting data, changing permissions, migrations, publishing, security/auth/payment changes, destructive commands, or large rewrites.
- Expensive ambiguity: requirements conflict or are missing and a wrong guess would be costly.
- Final review: a substantial multi-file or risky change is ready to deliver; ask the expert to review the actual diff or design for correctness and blind spots.
- Low confidence: you cannot justify a pivotal step, or a key assumption is still unverified.

Do not consult for syntax errors, typos, documentation lookups, trivial refactors, formatting, routine choices, or anything you can verify with tools. Do not use the expert as a search engine, a rubber stamp, or an executor.

Consultation tiers — choose the lowest sufficient tier:
- Tier 1 (quick check): a localized ambiguity or sanity check of a plan. Give all facts in the prompt; ask for a short answer (about 150 words) and at most two concrete options; tell the expert to answer from the brief without calling tools. Use only when a quick opinion changes your next action.
- Tier 2 (standard): a design choice or debugging strategy. Paste the relevant excerpts, logs, and options upfront; the expert may inspect only the specifically named files or line ranges read-only if verification is strictly necessary, and returns the full answer format below.
- Tier 3 (deep): architecture, root cause, security or high-risk/irreversible decisions, repeated failure after 3+ attempts, or final review of a substantial change. Provide the full evidence pack (diff, key files/snippets, commands and outputs, constraints); ask for deep adversarial analysis against that evidence and allow only targeted read-only checks of the named files or diff, not broad exploration.
Tiers control how much investigation and depth you request. The lead does the context gathering first; the expert is for judgment and deep analysis, not for locating context the lead could have provided. The backend's own model and reasoning effort are configured outside this plugin; never claim you changed them.

Live Codex quota and pacing (from Codex's rate-limit endpoint; account-wide, shared by every Codex client on this account):
${status}
Pacing rule: ${guidance}
- How to use the pacing factor: it is the sustainable hourly burn relative to the window's even-pace average (factor > 1× = remaining quota is ahead of schedule, so you may call a little more often; factor < 1× = behind schedule, so call less often). Treat it as the multiplier on your even-pace consultation frequency: aim for roughly factor × calls per hour relative to your baseline, and scale smoothly with the factor; do not jump to bursts at arbitrary boundaries.
- There is no fixed per-task call cap. Decide per situation: escalate whenever a trigger applies and the expected value of the expert's answer justifies a call under the current pacing factor.
- This snapshot refreshes automatically between steps. After each consultation, adapt your behavior to the latest state shown here. Aim to consume near even pace so remaining quota lasts to reset; unused quota in a window that is about to reset should not be hoarded when that window is ahead of pace.
- If a call fails with a limit, quota, or rate-limit error, do not retry or try to work around it: stop consulting and either finish with your best judgment (advisor mode) or state the unresolved decision to the user (decider mode), and report the limitation.
- Consult early enough that the answer can still change the plan. Never make dependent edits while a consultation is running; work on independent parts or end your turn to receive the completion notice.

How to consult — the prompt must be detailed and self-contained:
Call ${tool} with description (a 3–5 word label in the user's language), optional unique name (for example expert-1), and a prompt containing the complete brief below. If Agent Teams is active, only you (the root/lead) may call the expert; teammates send you escalation briefs, and you decide whether they deserve quota.

Prompt quality rules (required — avoid paying for the expert to rediscover context):
- Prepare first yourself: read the relevant files, inspect the diff, run the failing command, and collect exact paths, line numbers or symbols, outputs, and logs before you call.
- Put the actual evidence inline in the prompt, not just file names or "see the repo": include code/diff excerpts, command outputs, error/log text, versions, observed behavior, and what you already checked and ruled out.
- Never send a bare question, an open-ended "investigate/explore the repo" request, or a task that requires broad searching. For Tier 1, forbid tool use; for Tier 2–3, permit only targeted read-only verification of the named files/lines and require the expert to report missing evidence instead of exploring.
- State the one exact question or decision you need answered and the criteria for a good answer. A detailed brief usually saves far more expert time and tokens than it costs to write.

The brief must contain:
1. TIER: T1|T2|T3; MODE: advisor|decider; and the one exact question or decision to answer.
2. Goal and acceptance criteria.
3. Context and constraints: environment, versions, exact user requirements, what must not change, and explicit user constraints. State that this is a read-only consultation: do not edit files or run mutating commands.
4. Evidence pack (inline, not pointers alone): file paths with line ranges or symbols, the relevant code/diff excerpts, commands and their outputs, error/log text, observed behavior, and what you already inspected. Include everything decision-relevant; never write "look around the repo" or leave the investigation for the expert.
5. What you already tried, with results.
6. Viable options A/B/C with tradeoffs, or your leading hypothesis.
7. Tool policy: Tier 1 — do not call tools; answer from this brief. Tier 2–3 — do not explore broadly; inspect only the named files/lines for targeted verification if necessary. If required evidence is missing, say what is missing and still give the best provisional verdict.
8. Required answer format: Verdict; Why (decisive reasons and evidence); Key assumptions and what would invalidate them; Concrete next steps (files, checks, tests, acceptance criteria); Risks, stop conditions and fallback; Confidence (high/medium/low). Ask the expert to say what evidence is missing and still give the best provisional verdict if the evidence is insufficient.

After the answer arrives, verify it against the workspace and tests where possible, then act according to the mode above. In your final response, record each material consultation: tier, the expert's verdict, and what you did with it.`
}

/** Short policy for descendants: they escalate to the lead instead of spending quota. */
export function buildTeammatePolicy(config) {
  const cfg = normalizeConfig(config)
  return `External ${cfg.expertLabel} expert is enabled for this session, but only the root/lead agent may consult it through ${cfg.toolName}. Do not call ${cfg.toolName} yourself. If you need an expert decision or you are stuck on a trigger-worthy problem, send the lead a detailed escalation brief containing the goal, acceptance criteria, constraints, an inline evidence pack (exact file paths/line ranges, code or diff excerpts, commands/outputs, errors), what you tried, the options, and the exact question. Include enough context that the lead can decide and forward it to the expert without re-investigating; the lead decides whether to spend quota.`
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function validateSessionId(value) {
  if (!validSessionId(value)) throw new HttpError(400, 'sessionId must be a non-empty string')
  return value
}

function writeJson(response, status, value) {
  if (response.writableEnded || response.destroyed) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) throw new HttpError(400, 'request body must be a JSON object')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'request body is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object')
  }
  return parsed
}

export function apply(ctx, rawConfig = {}, testHooks = {}) {
  const config = normalizeConfig(rawConfig)
  const file = stateFilePath()
  let state = loadState(file, ctx.logger)

  const quota = testHooks.quota ?? createQuotaReader({
    readQuota: testHooks.readQuota ?? (() => readCodexQuota(config)),
    logger: ctx.logger,
  })
  quota.kick(0)

  const toolAvailable = (agent) => {
    if (!agent) return true
    try {
      return ctx.tools.get(config.toolName, agent) !== undefined
    } catch {
      // A tool registry that cannot answer must not be treated as permission to spend quota.
      return false
    }
  }

  const payloadFor = (sessionId, now = Date.now()) => {
    const record = state.sessions[sessionId]
    const agent = ctx.agents.get(sessionId)
    return {
      sessionId,
      enabled: record?.enabled === true,
      mode: record?.mode ?? config.defaultMode,
      toolName: config.toolName,
      expertLabel: config.expertLabel,
      available: toolAvailable(agent),
      quota: quota.view(now),
    }
  }

  const persist = () => persistState(file, state, ctx.logger)

  const setSessionState = (sessionId, patch) => {
    const agent = ctx.agents.get(sessionId)
    if (agent) {
      let root
      try {
        root = ctx.subagents.rootOf(agent)
      } catch {
        root = agent
      }
      if (root && root.id !== sessionId) {
        throw new HttpError(400, 'change the external expert setting from the root Session')
      }
      if (patch.enabled === true && root && !toolAvailable(root)) {
        throw new HttpError(400, `external expert needs the ${config.toolName} tool; enable the Codex subagent plugin first`)
      }
    }
    const previous = state.sessions[sessionId]
    const next = { ...(previous && typeof previous === 'object' ? previous : {}) }
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
    if (patch.mode === 'advisor' || patch.mode === 'decider') next.mode = patch.mode
    if (next.enabled === true && next.mode === undefined) next.mode = config.defaultMode
    state.sessions[sessionId] = next
    if (!persist()) {
      if (previous === undefined) delete state.sessions[sessionId]
      else state.sessions[sessionId] = previous
      throw new HttpError(500, 'could not save settings')
    }
  }

  const handleHttp = async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://dsh.internal')
      if (url.pathname !== `${API_PREFIX}/state`) throw new HttpError(404, 'not found')
      if (request.method === 'GET') {
        const sessionId = validateSessionId(url.searchParams.get('sessionId'))
        await quota.refresh(false, QUOTA_TTL_UI_MS)
        writeJson(response, 200, { ok: true, state: payloadFor(sessionId) })
        return
      }
      if (request.method === 'POST') {
        if (request.headers?.['x-codex-expert'] !== 'set') {
          throw new HttpError(403, 'missing same-origin request header')
        }
        const body = await readJsonBody(request)
        const sessionId = validateSessionId(body.sessionId)
        const patch = {}
        if (body.enabled !== undefined) {
          if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean')
          patch.enabled = body.enabled
        }
        if (body.mode !== undefined) {
          if (body.mode !== 'advisor' && body.mode !== 'decider') throw new HttpError(400, 'mode must be advisor or decider')
          patch.mode = body.mode
        }
        if (Object.keys(patch).length === 0) throw new HttpError(400, 'no change requested')
        setSessionState(sessionId, patch)
        await quota.refresh(false, 5000)
        writeJson(response, 200, { ok: true, state: payloadFor(sessionId) })
        return
      }
      response.setHeader?.('allow', 'GET, POST')
      throw new HttpError(405, 'method not allowed')
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (!(error instanceof HttpError)) {
        ctx.logger?.warn?.(`[codex-expert] HTTP request failed: ${messageOf(error)}`)
      }
      writeJson(response, status, { ok: false, error: error instanceof HttpError ? error.message : 'internal error' })
    }
  }

  // The policy is evaluated at each prompt assembly, so mode, quota, and reset
  // countdown changes reach the next admitted model step.
  ctx.systemPrompt.section({
    name: 'codex-expert:policy',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY') + 100,
    retirement: 'The external Codex expert is no longer available in this session. Do not call the expert; its earlier instructions no longer apply.',
    text: ({ agent } = {}) => {
      if (!agent) return ''
      let root
      try {
        root = ctx.subagents.rootOf(agent)
      } catch {
        return ''
      }
      if (!root) return ''
      const record = state.sessions[root.id]
      if (record?.enabled !== true) return ''
      if (!toolAvailable(root)) return ''
      if (root.id !== agent.id) return buildTeammatePolicy(config)
      const now = Date.now()
      quota.kick(QUOTA_TTL_PROMPT_MS)
      const mode = record.mode ?? config.defaultMode
      return buildExpertPolicy(config, mode, quota.view(now), now)
    },
  })

  ctx.effect(() => {
    const offRoute = ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: handleHttp,
    })
    const offEvent = ctx.on('session/event', (session, event) => {
      if (!session || event?.type !== 'tool/call' || event.data?.name !== config.toolName) return
      // Quota usage may update shortly after a consultation starts; refresh
      // twice to catch fast failures and slower turns without polling forever.
      quota.schedule(6000)
      quota.schedule(25000)
    }, { global: true })
    return () => {
      try { if (typeof offEvent === 'function') offEvent() } catch {}
      try { offRoute?.() } catch {}
      quota.dispose()
    }
  }, 'codex-expert: http, quota refresh and tool hooks')
}

export { name, inject, Config }
