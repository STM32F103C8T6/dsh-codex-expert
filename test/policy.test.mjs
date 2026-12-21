import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  apply,
  buildExpertPolicy,
  buildTeammatePolicy,
  createQuotaReader,
  normalizeConfig,
  normalizeQuotaResponse,
  paceWindow,
  pacingGuidance,
  quotaPacing,
  sanitizeState,
} from '../index.js'

const tmp = mkdtempSync(join(tmpdir(), 'dsh-codex-expert-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = tmp

function makeQuota({
  fiveUsed = 5,
  weekUsed = 10,
  fiveResetsInMs = 4 * 3600 * 1000,
  weekResetsInMs = 6 * 24 * 3600 * 1000,
  stale = false,
  available = true,
  error = null,
  planType = 'plus',
  rateLimitReachedType = null,
  spendControlReached = null,
  resetCredits = 0,
  now = Date.now(),
} = {}) {
  const window = (used, resetsInMs, mins) => ({
    usedPercent: used,
    remainingPercent: 100 - used,
    windowDurationMins: mins,
    resetsAt: Math.floor((now + resetsInMs) / 1000),
  })
  return {
    available,
    stale,
    refreshing: false,
    error,
    fetchedAt: now,
    ageMs: 0,
    planType,
    limitId: 'codex',
    limitName: null,
    fiveHour: fiveUsed === null ? null : window(fiveUsed, fiveResetsInMs, 300),
    weekly: weekUsed === null ? null : window(weekUsed, weekResetsInMs, 10080),
    rateLimitReachedType,
    spendControlReached,
    resetCredits,
  }
}

function makeHarness({ toolPresent = true, toolThrows = false } = {}) {
  const root = { id: 'session-root' }
  const child = { id: 'session-child', __root: root }
  const other = { id: 'session-other' }
  const agents = new Map([['session-root', root], ['session-child', child], ['session-other', other]])
  let section
  let route
  let eventListener
  const cleanups = []
  const logs = []
  let quotaValue = makeQuota()
  let quotaError = null
  const ctx = {
    logger: { warn: (...args) => logs.push(args.join(' ')) },
    agents: { get: id => agents.get(id) },
    subagents: { rootOf: agent => agent.__root ?? agent },
    tools: {
      get: (name, agent) => {
        if (toolThrows) throw new Error('tool registry unavailable')
        return (toolPresent && name === 'subagent_codex' && agent) ? { name } : undefined
      },
    },
    systemPrompt: {
      getSectionOrder: name => (name === 'TEAM_POLICY' ? 600 : 0),
      section: definition => { section = definition; return () => {} },
    },
    webServer: {
      register: definition => { route = definition; return () => {} },
    },
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return cleanup },
    on: (event, listener) => { if (event === 'session/event') eventListener = listener; return () => {} },
  }
  const quota = createQuotaReader({
    readQuota: async () => {
      if (quotaError) throw new Error(quotaError)
      return { ...quotaValue, fetchedAt: Date.now(), ageMs: 0 }
    },
    logger: ctx.logger,
  })
  return {
    ctx, root, child, other, agents, logs, quota,
    get section() { return section },
    get route() { return route },
    get eventListener() { return eventListener },
    setQuota(next) { quotaValue = next },
    setQuotaError(message) { quotaError = message },
    install(config = {}) { apply(ctx, config, { quota }) },
    promptFor(agent) { return section.text({ agent }) },
    emitCall(session, name = 'subagent_codex') {
      eventListener(session, { type: 'tool/call', data: { name } })
    },
    cleanup() {
      for (const cleanup of cleanups.splice(0)) {
        try { cleanup() } catch {}
      }
    },
  }
}

async function getState(h, sessionId) {
  let status = 0
  let body = ''
  const response = {
    writableEnded: false,
    destroyed: false,
    writeHead(code) { status = code },
    end(chunk) { body = chunk; this.writableEnded = true },
  }
  await h.route.handler(
    { url: '/codex-expert/api/state?sessionId=' + encodeURIComponent(sessionId), method: 'GET', headers: {} },
    response,
  )
  return { status, json: JSON.parse(body) }
}

async function postState(h, payload, headers = { 'x-codex-expert': 'set' }) {
  let status = 0
  let body = ''
  const response = {
    writableEnded: false,
    destroyed: false,
    writeHead(code) { status = code },
    end(chunk) { body = chunk; this.writableEnded = true },
  }
  const request = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')])
  request.url = '/codex-expert/api/state'
  request.method = 'POST'
  request.headers = headers
  await h.route.handler(request, response)
  return { status, json: JSON.parse(body) }
}

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log('ok', passed, '-', name)
}

try {
  await test('config defaults and overrides', () => {
    const defaults = normalizeConfig({})
    assert.equal(defaults.toolName, 'subagent_codex')
    assert.equal(defaults.expertLabel, 'Codex')
    assert.equal(defaults.defaultMode, 'advisor')
    assert.equal(defaults.codexBinary, undefined)
    const custom = normalizeConfig({ defaultMode: 'decider', toolName: 'my_codex', codexBinary: ' C:/codex.exe ' })
    assert.equal(custom.defaultMode, 'decider')
    assert.equal(custom.toolName, 'my_codex')
    assert.equal(custom.codexBinary, 'C:/codex.exe')
  })

  await test('sanitizeState keeps switch/mode and drops malformed or legacy fields', () => {
    const state = sanitizeState({
      version: 1,
      sessions: {
        'session-a': { enabled: true, mode: 'decider', calls: [1, 2, 3], caps: { callsPer5h: 6 } },
        'session-b': { mode: 'weird', calls: 'nope' },
        'session-c': null,
        '': { enabled: true },
      },
    })
    assert.deepEqual(Object.keys(state.sessions).sort(), ['session-a'])
    assert.deepEqual(state.sessions['session-a'], { enabled: true, mode: 'decider' })
  })

  await test('normalizeQuotaResponse reads the live-shaped rate-limit payload', () => {
    const now = 1797600000000
    const quota = normalizeQuotaResponse({
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1797709608 },
        secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1798206066 },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
        spendControlReached: false,
        planType: 'plus',
        rateLimitReachedType: null,
      },
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      accountId: 'should-not-be-copied',
    }, now)
    assert.equal(quota.fetchedAt, now)
    assert.equal(quota.planType, 'plus')
    assert.equal(quota.fiveHour.usedPercent, 5)
    assert.equal(quota.fiveHour.remainingPercent, 95)
    assert.equal(quota.fiveHour.windowDurationMins, 300)
    assert.equal(quota.fiveHour.resetsAt, 1797709608)
    assert.equal(quota.weekly.usedPercent, 10)
    assert.equal(quota.weekly.remainingPercent, 90)
    assert.equal(quota.weekly.windowDurationMins, 10080)
    assert.equal(quota.resetCredits, 0)
    assert.equal('accountId' in quota, false)
    assert.throws(() => normalizeQuotaResponse({}), /codex bucket/)
    const noReset = normalizeQuotaResponse({
      rateLimits: {
        primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: null },
        secondary: null,
      },
    })
    assert.equal(noReset.fiveHour.usedPercent, 1)
    assert.equal(noReset.fiveHour.resetsAt, null)
    assert.equal(noReset.weekly, null)
    const nullUsed = normalizeQuotaResponse({
      rateLimits: {
        primary: { usedPercent: null, windowDurationMins: 300, resetsAt: null },
        secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1798206066 },
      },
    })
    assert.equal(nullUsed.fiveHour, null)
    assert.equal(nullUsed.weekly.usedPercent, 10)
    assert.equal(nullUsed.weekly.windowDurationMins, 10080)
  })

  await test('quotaPacing computes sustainable hourly budget and even-pace factors', () => {
    const now = 1_800_000_000_000
    const resetAt = (hoursFromNow) => Math.floor(now / 1000 + hoursFromNow * 3600)
    const five = paceWindow({
      usedPercent: 40,
      remainingPercent: 60,
      windowDurationMins: 300,
      resetsAt: resetAt(2.5),
    }, 5, now)
    assert.equal(five.hoursLeft, 2.5)
    assert.equal(five.evenRemaining, 50)
    assert.equal(five.headroom, 10)
    assert.equal(five.hourlyBudget, 24)
    assert.equal(five.paceFactor, 1.2)
    assert.equal(five.steadyHourly, 20)

    const base = makeQuota({
      fiveUsed: 40, weekUsed: 50,
      fiveResetsInMs: 2.5 * 3600 * 1000,
      weekResetsInMs: 84 * 3600 * 1000,
      now,
    })
    const pacing = quotaPacing(base, now)
    assert.equal(pacing.status, 'ok')
    assert.equal(pacing.fiveHour.paceFactor, 1.2)
    assert.equal(pacing.weekly.paceFactor, 1)
    assert.equal(pacing.factor, 1)
    assert.equal(pacing.binding, 'weekly')

    const weekDeficit = makeQuota({
      fiveUsed: 10, weekUsed: 70,
      fiveResetsInMs: 4 * 3600 * 1000,
      weekResetsInMs: 84 * 3600 * 1000,
      now,
    })
    const deficitPacing = quotaPacing(weekDeficit, now)
    assert.equal(deficitPacing.status, 'ok')
    assert.equal(deficitPacing.fiveHour.paceFactor, 1.125)
    assert.equal(deficitPacing.weekly.paceFactor, 0.6)
    assert.equal(deficitPacing.factor, 0.6)
    assert.equal(deficitPacing.binding, 'weekly')
  })

  await test('quotaPacing handles limits, staleness, loading, and missing resets', () => {
    const now = 1_800_000_000_000
    const base = makeQuota({ now })
    assert.equal(quotaPacing({ available: false, refreshing: false }, now).status, 'unavailable')
    assert.equal(quotaPacing({ available: false, refreshing: true, error: null }, now).status, 'loading')
    assert.equal(quotaPacing({ ...base, stale: true }, now).status, 'stale')
    assert.equal(quotaPacing({ ...base, stale: true }, now).factor, null)
    const failed = quotaPacing({ ...base, error: 'refresh failed' }, now)
    assert.equal(failed.status, 'error')
    assert.equal(failed.factor, null)
    assert.equal(failed.binding, null)
    assert.equal(failed.fiveHour.usedPercent, 5)
    assert.equal(failed.weekly.usedPercent, 10)
    assert.equal(quotaPacing({ ...base, stale: true, error: 'refresh failed' }, now).status, 'stale')
    assert.equal(quotaPacing(makeQuota({ fiveUsed: 100, now }), now).status, 'exhausted')
    assert.equal(quotaPacing(makeQuota({ rateLimitReachedType: 'primary', now }), now).status, 'exhausted')
    assert.equal(quotaPacing(makeQuota({ spendControlReached: true, now }), now).status, 'exhausted')
    const noResets = makeQuota({ now })
    noResets.fiveHour.resetsAt = null
    noResets.weekly.resetsAt = null
    const unknown = quotaPacing(noResets, now)
    assert.equal(unknown.status, 'unknown')
    assert.equal(unknown.factor, null)
    const passedReset = makeQuota({ fiveResetsInMs: -1000, now })
    const stale = quotaPacing(passedReset, now)
    assert.equal(stale.status, 'stale')
    assert.equal(stale.factor, null)
    assert.equal(stale.fiveHour.paceFactor, null)
  })

  await test('pacingGuidance scales smoothly with the factor and reset proximity', () => {
    const guidanceFor = (factor, extra = {}) => pacingGuidance({
      status: 'ok', factor, binding: 'fiveHour',
      fiveHour: { hoursLeft: 2, remainingPercent: 50, paceFactor: factor },
      weekly: null,
      ...extra,
    }, null)
    assert.match(guidanceFor(0.4), /well below even pace \(0\.40×\)/)
    assert.match(guidanceFor(0.75), /below even pace \(0\.75×\)/)
    assert.match(guidanceFor(1.0), /near even pace \(1\.00×\)/)
    assert.match(guidanceFor(1.3), /above even pace \(1\.30×\)/)
    assert.match(guidanceFor(1.7), /well above even pace \(1\.70×\)/)

    const now = 1_800_000_000_000
    const surplusSoon = makeQuota({
      fiveUsed: 5, weekUsed: 50,
      fiveResetsInMs: 30 * 60 * 1000,
      weekResetsInMs: 84 * 3600 * 1000,
      now,
    })
    const surplusPacing = quotaPacing(surplusSoon, now)
    assert.equal(surplusPacing.status, 'ok')
    const surplusText = pacingGuidance(surplusPacing, surplusSoon, now)
    assert.match(surplusText, /do not hoard it—use it on valuable consultations/)

    const lowSoon = makeQuota({
      fiveUsed: 95, weekUsed: 50,
      fiveResetsInMs: 20 * 60 * 1000,
      weekResetsInMs: 84 * 3600 * 1000,
      now,
    })
    const lowPacing = quotaPacing(lowSoon, now)
    const lowText = pacingGuidance(lowPacing, lowSoon, now)
    assert.match(lowText, /below even pace/)
    assert.match(lowText, /waiting restores the full allowance/)
    assert.doesNotMatch(lowText, /do not hoard it/)

    const exhausted = quotaPacing(makeQuota({ fiveUsed: 100, now }), now)
    assert.match(pacingGuidance(exhausted), /Do not call the expert/)
    const exhaustedWithError = quotaPacing({ ...makeQuota({ fiveUsed: 100, now }), error: 'refresh failed' }, now)
    assert.equal(exhaustedWithError.status, 'exhausted')
    assert.match(pacingGuidance(exhaustedWithError), /Do not call the expert/)
    const unavailable = quotaPacing({ available: false }, now)
    assert.match(pacingGuidance(unavailable), /There is no fixed per-task call cap/)
  })

  await test('refresh failure with a recent snapshot withholds positive pacing until recovery', async () => {
    const now0 = 1_800_000_000_000
    let now = now0
    let fail = false
    const resetAt = hours => Math.floor(now0 / 1000 + hours * 3600)
    const snapshot = {
      fetchedAt: now0,
      planType: 'plus',
      limitId: 'codex',
      limitName: null,
      fiveHour: { usedPercent: 0, remainingPercent: 100, windowDurationMins: 300, resetsAt: resetAt(4) },
      weekly: { usedPercent: 0, remainingPercent: 100, windowDurationMins: 10080, resetsAt: resetAt(144) },
      rateLimitReachedType: null,
      spendControlReached: null,
      resetCredits: 0,
    }
    const reader = createQuotaReader({
      now: () => now,
      readQuota: async () => {
        if (fail) throw new Error('simulated quota backend failure')
        return { ...snapshot, fetchedAt: now }
      },
    })
    const config = normalizeConfig({})
    try {
      await reader.refresh(true)
      const ok = reader.view(now)
      assert.equal(ok.pacing.status, 'ok')
      assert.ok(ok.pacing.factor > 1)
      assert.match(pacingGuidance(ok.pacing, ok, now), /above even pace/)
      assert.doesNotMatch(buildExpertPolicy(config, 'advisor', ok, now), /Latest quota refresh failed/)

      fail = true
      now += 1000
      await reader.refresh(true)
      const failed = reader.view(now)
      assert.equal(failed.available, true)
      assert.equal(failed.stale, false)
      assert.match(failed.error, /simulated quota backend failure/)
      assert.equal(failed.pacing.status, 'error')
      assert.equal(failed.pacing.factor, null)
      assert.equal(failed.pacing.binding, null)
      assert.equal(failed.fiveHour.usedPercent, 0)
      assert.equal(failed.fiveHour.remainingPercent, 100)
      assert.equal(failed.weekly.usedPercent, 0)
      assert.equal(failed.pacing.fiveHour.usedPercent, 0)
      assert.equal(failed.pacing.weekly.usedPercent, 0)
      const failedGuidance = pacingGuidance(failed.pacing, failed, now)
      assert.match(failedGuidance, /latest quota refresh failed/i)
      assert.match(failedGuidance, /conservatively/)
      assert.match(failedGuidance, /do not increase consultations until a refresh succeeds/)
      assert.doesNotMatch(failedGuidance, /above even pace|you may consult somewhat more often/)
      const failedPolicy = buildExpertPolicy(config, 'advisor', failed, now)
      assert.match(failedPolicy, /5-hour window: 0% used, 100% remaining/)
      assert.match(failedPolicy, /Overall pacing factor unavailable while the latest refresh has failed/)
      assert.match(failedPolicy, /Latest quota refresh failed \(simulated quota backend failure\)/)
      assert.match(failedPolicy, /not permission to call more often/)
      assert.match(failedPolicy, /Pacing rule: The latest quota refresh failed/)
      assert.doesNotMatch(failedPolicy, /above even pace|you may consult somewhat more often|sustainable hourly budget/)
      assert.doesNotMatch(failedPolicy, /Overall pacing factor: 1\./)

      fail = false
      now += 1000
      await reader.refresh(true)
      const recovered = reader.view(now)
      assert.equal(recovered.error, null)
      assert.equal(recovered.stale, false)
      assert.equal(recovered.pacing.status, 'ok')
      assert.ok(recovered.pacing.factor > 1)
      assert.match(pacingGuidance(recovered.pacing, recovered, now), /above even pace/)
      const recoveredPolicy = buildExpertPolicy(config, 'advisor', recovered, now)
      assert.match(recoveredPolicy, /Overall pacing factor: \d+\.\d+×/)
      assert.doesNotMatch(recoveredPolicy, /Latest quota refresh failed/)
    } finally {
      reader.dispose()
    }
  })

  await test('policy carries live quota, pacing guidance, triggers, tiers, and brief format', () => {
    const config = normalizeConfig({})
    const quota = makeQuota({ fiveUsed: 5, weekUsed: 10, planType: 'plus' })
    const advisor = buildExpertPolicy(config, 'advisor', quota)
    assert.match(advisor, /ADVISOR \(顾问模式\)/)
    assert.match(advisor, /Live Codex quota and pacing/)
    assert.match(advisor, /Plan: plus\./)
    assert.match(advisor, /5-hour window: 5% used, 95% remaining; resets in /)
    assert.match(advisor, /Weekly window: 10% used, 90% remaining; resets in /)
    assert.match(advisor, /sustainable hourly budget \d+(\.\d+)?%\/h/)
    assert.match(advisor, /even-pace remaining now/)
    assert.match(advisor, /Overall pacing factor: \d+\.\d+× \(binding: (5-hour|weekly) window\)/)
    assert.match(advisor, /near even pace/)
    assert.match(advisor, /There is no fixed per-task call cap/)
    assert.match(advisor, /multiplier on your even-pace consultation frequency/)
    assert.match(advisor, /scale smoothly with the factor/)
    assert.match(advisor, /the same problem has failed two fix attempts/)
    assert.match(advisor, /Tier 3 \(deep\)/)
    assert.match(advisor, /Required answer format: Verdict/)
    assert.match(advisor, /read-only consultation/)
    assert.match(advisor, /Prompt quality rules/)
    assert.match(advisor, /Evidence pack \(inline, not pointers alone\)/)
    assert.match(advisor, /Tool policy: Tier 1 — do not call tools/)
    assert.match(advisor, /Never send a bare question/)
    assert.doesNotMatch(advisor, /Tell the expert it can read the workspace itself/)
    assert.doesNotMatch(advisor, /Quota state:/)
    assert.doesNotMatch(advisor, /ABUNDANT|TIGHT|CRITICAL/)
    assert.doesNotMatch(advisor, /Per-task cap/)
    assert.doesNotMatch(advisor, /at most 2 consultation/)
    assert.doesNotMatch(advisor, /Local soft caps/)
    assert.doesNotMatch(advisor, /reserve/)
    const decider = buildExpertPolicy(config, 'decider', makeQuota({ fiveUsed: 80, weekUsed: 50 }))
    assert.match(decider, /DECIDER \(拍板模式\)/)
    assert.match(decider, /binding/)
    assert.match(decider, /re-consult once with the new evidence/)
    assert.match(decider, /well below even pace \(0\.25×\)/)
    assert.match(decider, /binding: 5-hour window/)
    assert.doesNotMatch(decider, /Quota state:/)
    const unavailable = buildExpertPolicy(config, 'advisor', makeQuota({ available: false, error: 'auth missing' }))
    assert.match(unavailable, /Live Codex quota is unavailable \(auth missing\)/)
    assert.match(unavailable, /no fixed per-task call cap/)
    assert.doesNotMatch(unavailable, /Quota state:/)
    const loading = buildExpertPolicy(config, 'advisor', {
      ...makeQuota({ available: false }), refreshing: true, error: null,
    })
    assert.match(loading, /Live Codex quota is loading/)
    assert.match(loading, /snapshot is loading/)
    assert.doesNotMatch(loading, /Quota state:/)
    const teammate = buildTeammatePolicy(config)
    assert.match(teammate, /Do not call subagent_codex yourself/)
    assert.match(teammate, /inline evidence pack/)
  })

  await test('GET state, CSRF guard, POST toggle, persistence, and root gating', async () => {
    const h = makeHarness()
    h.install({})
    const initial = await getState(h, 'session-root')
    assert.equal(initial.status, 200)
    assert.equal(initial.json.state.enabled, false)
    assert.equal(initial.json.state.mode, 'advisor')
    assert.equal(initial.json.state.available, true)
    assert.equal(initial.json.state.quota.available, true)
    assert.equal(initial.json.state.quota.fiveHour.usedPercent, 5)
    assert.equal(initial.json.state.quota.pacing.status, 'ok')
    assert.equal(typeof initial.json.state.quota.pacing.factor, 'number')
    assert.equal(typeof initial.json.state.quota.pacing.fiveHour.hourlyBudget, 'number')
    assert.ok(initial.json.state.quota.pacing.fiveHour.hourlyBudget > 20)
    assert.ok(initial.json.state.quota.pacing.fiveHour.hourlyBudget < 30)
    assert.equal(h.promptFor(h.root), '')

    const forbidden = await postState(h, { sessionId: 'session-root', enabled: true }, {})
    assert.equal(forbidden.status, 403)

    const enabled = await postState(h, { sessionId: 'session-root', enabled: true })
    assert.equal(enabled.status, 200)
    assert.equal(enabled.json.state.enabled, true)
    assert.equal(enabled.json.state.mode, 'advisor')
    const file = join(tmp, 'codex-expert', 'state.json')
    assert.equal(existsSync(file), true)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(saved.sessions['session-root'], { enabled: true, mode: 'advisor' })
    const prompt = h.promptFor(h.root)
    assert.match(prompt, /ADVISOR \(顾问模式\)/)
    assert.match(prompt, /Overall pacing factor: \d+\.\d+×/)
    assert.match(prompt, /5-hour window: 5% used, 95% remaining/)
    assert.match(prompt, /sustainable hourly budget/)
    assert.doesNotMatch(prompt, /Quota state:/)
    assert.match(
      h.section.text({ agent: h.root, session: h.root, scope: h.root }),
      /Live Codex quota and pacing/,
    )
    assert.match(h.promptFor(h.child), /only the root\/lead agent may consult/)
    assert.equal(h.section.order, 700)
    assert.equal(h.route.kind, 'prefix')
    assert.equal(h.route.path, '/codex-expert/api')

    const decider = await postState(h, { sessionId: 'session-root', mode: 'decider' })
    assert.equal(decider.json.state.mode, 'decider')
    assert.match(h.promptFor(h.root), /DECIDER \(拍板模式\)/)

    const badMode = await postState(h, { sessionId: 'session-root', mode: 'boss' })
    assert.equal(badMode.status, 400)

    const childWrite = await postState(h, { sessionId: 'session-child', mode: 'advisor' })
    assert.equal(childWrite.status, 400)
    assert.match(childWrite.json.error, /root Session/)

    const h2 = makeHarness()
    h2.install({})
    const reloaded = await getState(h2, 'session-root')
    assert.equal(reloaded.json.state.enabled, true)
    assert.equal(reloaded.json.state.mode, 'decider')
    assert.match(h2.promptFor(h2.root), /DECIDER \(拍板模式\)/)
    h.cleanup()
    h2.cleanup()
  })

  await test('quota changes drive the next prompt state without a per-task cap', async () => {
    const h = makeHarness()
    h.install({})
    await postState(h, { sessionId: 'session-root', enabled: true })
    h.setQuota(makeQuota({ fiveUsed: 92, weekUsed: 40 }))
    await h.quota.refresh(true)
    const below = h.promptFor(h.root)
    assert.match(below, /well below even pace \(0\.10×\)/)
    assert.match(below, /binding: 5-hour window/)
    assert.match(below, /5-hour window: 92% used, 8% remaining/)
    assert.doesNotMatch(below, /Quota state:/)
    h.setQuota(makeQuota({ fiveUsed: 100, weekUsed: 40 }))
    await h.quota.refresh(true)
    const exhausted = h.promptFor(h.root)
    assert.match(exhausted, /Overall pacing factor: 0×/)
    assert.match(exhausted, /Do not call the expert/)
    h.setQuota(makeQuota({ fiveUsed: 5, weekUsed: 10 }))
    await h.quota.refresh(true)
    const abundant = h.promptFor(h.root)
    assert.match(abundant, /Overall pacing factor: 1\.05×/)
    assert.match(abundant, /near even pace/)
    assert.doesNotMatch(abundant, /Quota state:/)
    h.cleanup()
  })

  await test('quota read failure falls back to conservative unknown state', async () => {
    const h = makeHarness()
    h.setQuotaError('auth missing')
    h.install({})
    await postState(h, { sessionId: 'session-root', enabled: true })
    const state = await getState(h, 'session-root')
    assert.equal(state.json.state.quota.available, false)
    assert.equal(state.json.state.quota.pacing.status, 'unavailable')
    assert.match(state.json.state.quota.error, /auth missing/)
    const prompt = h.promptFor(h.root)
    assert.match(prompt, /Live Codex quota is unavailable \(auth missing\)/)
    assert.match(prompt, /no fixed per-task call cap/i)
    assert.doesNotMatch(prompt, /Quota state:/)
    assert.match(prompt, /if a call fails with a limit\/quota\/rate-limit error/i)
    h.cleanup()
  })

  await test('missing Codex tool is reported and blocks enabling', async () => {
    rmSync(join(tmp, 'codex-expert'), { recursive: true, force: true })
    const h = makeHarness({ toolPresent: false })
    h.install({})
    const initial = await getState(h, 'session-root')
    assert.equal(initial.json.state.available, false)
    const enabling = await postState(h, { sessionId: 'session-root', enabled: true })
    assert.equal(enabling.status, 400)
    assert.match(enabling.json.error, /subagent_codex/)
    assert.equal(h.promptFor(h.root), '')
    h.cleanup()
  })

  await test('tool registry failure fails closed', async () => {
    rmSync(join(tmp, 'codex-expert'), { recursive: true, force: true })
    const h = makeHarness({ toolThrows: true })
    h.install({})
    const initial = await getState(h, 'session-root')
    assert.equal(initial.json.state.available, false)
    const enabling = await postState(h, { sessionId: 'session-root', enabled: true })
    assert.equal(enabling.status, 400)
    assert.match(enabling.json.error, /subagent_codex/)
    assert.equal(h.promptFor(h.root), '')
    h.cleanup()
  })

  await test('persistence failure rolls back the in-memory selection', async () => {
    const h = makeHarness()
    const blockedRoot = mkdtempSync(join(tmpdir(), 'dsh-codex-expert-blocked-'))
    const blockedHome = join(blockedRoot, 'not-a-directory')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(blockedHome, 'x')
    process.env.DSH_HOME = blockedHome
    try {
      h.install({})
      const result = await postState(h, { sessionId: 'session-root', enabled: true })
      assert.equal(result.status, 500)
      assert.match(result.json.error, /could not save/)
      const state = await getState(h, 'session-root')
      assert.equal(state.json.state.enabled, false)
    } finally {
      process.env.DSH_HOME = tmp
      rmSync(blockedRoot, { recursive: true, force: true })
      h.cleanup()
    }
  })

  console.log(`all ${passed} tests passed`)
} finally {
  process.env.DSH_HOME = previousHome
  rmSync(tmp, { recursive: true, force: true })
}
