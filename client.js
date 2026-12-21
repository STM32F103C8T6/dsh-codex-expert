window.__ModuleLoader__.load({
  id: '@local/dsh-codex-expert',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useId, useRef, useState } = React

    const NS = 'codex-expert'
    // The menu unmounts its slot children every time it closes. Keep the last
    // known option state per session so reopening paints the real switch state
    // immediately instead of flashing off (or loading) and sliding on again.
    const optionStateCache = new Map()
    const zh = {
      label: '引入codex做外置专家',
      infoLabel: '关于引入codex做外置专家',
      desc: '遇到卡点或重要决策时，让 Codex 独立判断。按实时 5 小时/周额度与重置时间计算均匀消耗节奏，动态调整调用频率；不设固定每任务次数。',
      loading: '正在读取外置专家设置…',
      loadFailed: '无法读取外置专家设置：{message}',
      saveFailed: '无法保存外置专家设置：{message}',
      retry: '重试',
      unavailable: '未检测到 {tool}：请先启用 Codex subagent 插件。',
      modeGroup: '外置专家角色',
      modeLabel: '专家角色',
      modeAdvisor: '顾问模式',
      modeDecider: '拍板模式',
      advisorHint: '顾问模式：专家给建议，主智能体保留最终决定权。',
      deciderHint: '拍板模式：专家拍板，主智能体照做；只有新证据或结论不可执行时，才可复议一次。',
      quotaTitle: 'Codex 实时额度',
      quotaPlan: '套餐：{plan}',
      quotaFive: '5 小时：已用 {used}% · 剩余 {remaining}% · 约 {reset} 后重置',
      quotaWeek: '本周：已用 {used}% · 剩余 {remaining}% · 约 {reset} 后重置',
      quotaHourly: '每小时均额 {rate}%',
      paceLine: '均匀节奏系数：{factor}× · 以{window}为准 · {advice}',
      windowFive: '5 小时窗口',
      windowWeek: '每周窗口',
      paceVeryLow: '明显低于均匀节奏，仅高价值决策调用',
      paceLow: '低于均匀节奏，少调用一点',
      paceEven: '接近均匀节奏',
      paceHigh: '高于均匀节奏，可略多调用',
      paceVeryHigh: '明显高于均匀节奏，别囤额度',
      paceExhausted: '额度已耗尽或被限流，暂停调用',
      quotaCredits: '可用重置券：{n} 张',
      quotaStale: '数据可能已过期（上次读取 {age} 前）',
      quotaRefreshFailed: '最近一次刷新失败，显示的是上次成功读取的数据。',
      quotaUnavailable: 'Codex 额度暂不可用：{error}',
      quotaUnavailableNoError: 'Codex 额度暂不可用。',
      quotaLoading: '正在读取 Codex 额度…',
      resetUnknown: '重置时间未知',
      resetSoon: '即将重置',
      resetDue: '已到重置时间（等待刷新）',
      durDays: '{n} 天',
      durHours: '{n} 小时',
      durMinutes: '{n} 分钟',
      durUnderMinute: '不到 1 分钟',
    }
    const en = {
      label: 'Add Codex as external expert',
      infoLabel: 'About the external Codex expert',
      desc: 'Consult Codex on blockers or important decisions. Frequency follows an even-pacing rate computed from your live 5-hour/weekly quota and reset times; there is no fixed per-task call cap.',
      loading: 'Reading external expert settings…',
      loadFailed: 'Could not read external expert settings: {message}',
      saveFailed: 'Could not save external expert settings: {message}',
      retry: 'Retry',
      unavailable: '{tool} is not available. Enable the Codex subagent plugin first.',
      modeGroup: 'External expert role',
      modeLabel: 'Expert role',
      modeAdvisor: 'Advisor',
      modeDecider: 'Decider',
      advisorHint: 'Advisor: the expert recommends; this agent keeps the final decision.',
      deciderHint: 'Decider: the expert decides and this agent implements its verdict; only new evidence or an unclear/impossible verdict can reopen it, once.',
      quotaTitle: 'Live Codex quota',
      quotaPlan: 'Plan: {plan}',
      quotaFive: '5-hour: {used}% used · {remaining}% remaining · resets in {reset}',
      quotaWeek: 'Weekly: {used}% used · {remaining}% remaining · resets in {reset}',
      quotaHourly: 'hourly allowance {rate}%',
      paceLine: 'Even-pace factor: {factor}× · binding: {window} · {advice}',
      windowFive: '5-hour window',
      windowWeek: 'weekly window',
      paceVeryLow: 'well below even pace; only high-value decisions',
      paceLow: 'below even pace; call a bit less',
      paceEven: 'near even pace',
      paceHigh: 'above even pace; you can call a bit more',
      paceVeryHigh: 'well above even pace; do not hoard quota',
      paceExhausted: 'quota exhausted or limited; pause consultations',
      quotaCredits: 'Reset credits available: {n}',
      quotaStale: 'May be stale (last read {age} ago)',
      quotaRefreshFailed: 'Latest refresh failed; showing the last successful read.',
      quotaUnavailable: 'Codex quota is unavailable: {error}',
      quotaUnavailableNoError: 'Codex quota is unavailable.',
      quotaLoading: 'Reading Codex quota…',
      resetUnknown: 'reset time unknown',
      resetSoon: 'resetting soon',
      resetDue: 'reset time reached (refresh pending)',
      durDays: '{n}d',
      durHours: '{n}h',
      durMinutes: '{n}m',
      durUnderMinute: 'under 1 min',
    }

    const CSS = `
.dsh-ce-root[data-animate='false'] .dsh-ce-switch,
.dsh-ce-root[data-animate='false'] .dsh-ce-thumb,
.dsh-ce-root[data-animate='false'] .dsh-ce-seg-btn { transition: none; }
.dsh-ce-root { display: flex; flex-direction: column; gap: 3px; padding-top: 2px; }
.dsh-ce-row {
  position: relative; display: flex; align-items: center; justify-content: space-between;
  gap: 16px; min-height: 34px; padding: 0 8px; border-radius: var(--dsw-radius-md);
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px;
}
.dsh-ce-label { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.dsh-ce-info {
  appearance: none; position: relative; z-index: 1; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 20px; padding: 0; margin: 0; border: 0; border-radius: 999px;
  background: transparent; color: var(--dsw-alias-label-caption); cursor: pointer;
}
.dsh-ce-info svg { display: block; width: 11px; height: 11px; }
@media (hover: hover) {
  .dsh-ce-info:hover { color: var(--dsw-alias-label-secondary); }
}
.dsh-ce-info:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh-ce-tip {
  display: block; position: fixed; z-index: 1100; box-sizing: border-box;
  width: max-content; max-width: min(300px, calc(100vw - 24px));
  max-height: calc(100vh - 24px); overflow: auto;
  padding: 3px 7px; border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-tooltip-bg); color: var(--dsw-alias-tooltip-label);
  font-size: 13px; line-height: 20px; font-weight: 400; text-align: left;
  white-space: pre-line; overflow-wrap: break-word; pointer-events: none;
  animation: dsh-ce-tooltip-in 150ms var(--ds-ease-in-out);
}
@keyframes dsh-ce-tooltip-in { from { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .dsh-ce-tip { animation: none; }
}
.dsh-ce-caption {
  padding: 0 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px;
}
.dsh-ce-caption.dsh-ce-error {
  display: flex; align-items: flex-start; flex-wrap: wrap; gap: 4px 8px;
  color: var(--dsw-alias-state-error-primary);
}
.dsh-ce-retry {
  appearance: none; flex: none; padding: 0; border: 0; background: transparent;
  color: inherit; font: inherit; font-weight: 600; text-decoration: underline; cursor: pointer;
}
.dsh-ce-retry:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px; border-radius: 2px;
}
.dsh-ce-row .dsh-ce-switch { position: static; }
.dsh-ce-switch {
  box-sizing: border-box; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px;
  border: 0; border-radius: 999px; corner-shape: round;
  background: var(--dsw-alias-border-l3); cursor: pointer;
  transition: background-color 200ms var(--ds-ease-in-out), opacity 200ms var(--ds-ease-in-out);
}
.dsh-ce-switch::after {
  content: ''; position: absolute; inset: 0; border-radius: var(--dsw-radius-md);
}
.dsh-ce-switch[aria-checked='true'] { background: var(--dsw-alias-button-info-fill); }
@media (hover: hover) {
  .dsh-ce-switch:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-border-l3) 80%, var(--dsw-alias-label-primary));
  }
  .dsh-ce-switch[aria-checked='true']:hover:not(:disabled) {
    background: var(--dsw-alias-button-info-hover);
  }
  .dsh-ce-row:has(.dsh-ce-switch:not(:disabled)):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .dsh-ce-seg-btn:hover:not(:disabled):not([aria-checked='true']) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh-ce-row:has(.dsh-ce-switch:focus-visible) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-ce-switch:disabled { cursor: not-allowed; opacity: 0.45; }
.dsh-ce-switch[aria-busy='true'] { cursor: progress; opacity: 1; }
.dsh-ce-switch:focus-visible, .dsh-ce-seg-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh-ce-thumb {
  display: block; box-sizing: border-box; width: 16px; height: 16px; border-radius: 999px;
  corner-shape: round; background: var(--dsw-alias-switch-thumb);
  box-shadow: 0 1px 2px rgb(0 0 0 / 22%);
  transition: transform 220ms cubic-bezier(0.34, 1.4, 0.64, 1), width 160ms var(--ds-ease-in-out),
    background-color 200ms var(--ds-ease-in-out);
}
.dsh-ce-switch[aria-checked='true'] .dsh-ce-thumb { transform: translateX(16px); }
.dsh-ce-switch:active:not(:disabled) .dsh-ce-thumb { width: 20px; }
.dsh-ce-switch[aria-checked='true']:active:not(:disabled) .dsh-ce-thumb { transform: translateX(12px); }
.dsh-ce-switch[aria-busy='true'] .dsh-ce-thumb { animation: dsh-ce-switch-busy 900ms var(--ds-ease-in-out) infinite alternate; }
@keyframes dsh-ce-switch-busy { to { opacity: 0.45; } }
.dsh-ce-modes {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 3px 8px 0; min-height: 28px;
}
.dsh-ce-modes-label { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dsh-ce-seg {
  display: inline-flex; align-items: center; gap: 2px; padding: 2px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-ce-seg-btn {
  appearance: none; border: 0; margin: 0; background: transparent; cursor: pointer;
  padding: 3px 10px; border-radius: calc(var(--dsw-radius-md) - 2px);
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 18px;
  transition: background-color 120ms var(--ds-ease-in-out), color 120ms var(--ds-ease-in-out);
}
.dsh-ce-seg-btn[aria-checked='true'] {
  background: var(--dsw-alias-interactive-bg-hover-solid);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2);
}
.dsh-ce-seg-btn:disabled, .dsh-ce-seg-btn[aria-disabled='true'] { cursor: not-allowed; opacity: 0.5; }
@media (prefers-reduced-motion: reduce) {
  .dsh-ce-switch, .dsh-ce-thumb, .dsh-ce-seg-btn { transition: none; }
  .dsh-ce-switch[aria-busy='true'] .dsh-ce-thumb { animation: none; opacity: 0.6; }
}
`

    function errorMessage(error) {
      return error instanceof Error ? error.message : String(error)
    }

    async function readState(sessionId, signal) {
      const response = await fetch('/codex-expert/api/state?sessionId=' + encodeURIComponent(sessionId), {
        method: 'GET', cache: 'no-store', credentials: 'same-origin', signal,
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || !payload?.ok) throw new Error(payload?.error || ('HTTP ' + response.status))
      return payload.state
    }

    function formatSpan(ms, t, zeroKey, roundUp) {
      if (!Number.isFinite(ms)) return t('resetUnknown')
      if (ms <= 0) return t(zeroKey)
      const totalMinutes = ms < 60000 ? 0 : (roundUp ? Math.ceil(ms / 60000) : Math.floor(ms / 60000))
      if (totalMinutes < 1) return t('durUnderMinute')
      const days = Math.floor(totalMinutes / 1440)
      const hours = Math.floor((totalMinutes % 1440) / 60)
      const minutes = totalMinutes % 60
      const parts = []
      if (days > 0) parts.push(t('durDays', { n: days }))
      if (hours > 0) parts.push(t('durHours', { n: hours }))
      if ((days === 0 || hours === 0) && minutes > 0) parts.push(t('durMinutes', { n: minutes }))
      return parts.join(' ') || t('durUnderMinute')
    }

    function formatDuration(ms, t) {
      return formatSpan(ms, t, 'resetDue', true)
    }

    function formatElapsed(ms, t) {
      return formatSpan(ms, t, 'durUnderMinute', false)
    }

    function formatRate(value) {
      if (!Number.isFinite(value)) return '—'
      const rounded = Math.round(value * 100) / 100
      return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
    }

    function buildQuotaTip(t, quota) {
      if (!quota) return ''
      if (!quota.available) {
        if (quota.refreshing) return t('quotaLoading')
        return quota.error ? t('quotaUnavailable', { error: quota.error }) : t('quotaUnavailableNoError')
      }
      const now = Date.now()
      const lines = [t('quotaTitle')]
      if (quota.planType) lines.push(t('quotaPlan', { plan: quota.planType }))
      const windowLine = (key, pacingKey, window) => {
        if (!window) return null
        const remaining = typeof window.remainingPercent === 'number'
          ? window.remainingPercent
          : Math.max(0, 100 - window.usedPercent)
        const reset = typeof window.resetsAt === 'number'
          ? formatDuration(window.resetsAt * 1000 - now, t)
          : t('resetUnknown')
        let line = t(key, { used: window.usedPercent, remaining, reset })
        const hourly = quota.pacing?.status === 'ok' ? quota.pacing[pacingKey]?.hourlyBudget : null
        if (typeof hourly === 'number' && Number.isFinite(hourly)) {
          line += ' · ' + t('quotaHourly', { rate: formatRate(hourly) })
        }
        return line
      }
      const five = windowLine('quotaFive', 'fiveHour', quota.fiveHour)
      if (five) lines.push(five)
      const week = windowLine('quotaWeek', 'weekly', quota.weekly)
      if (week) lines.push(week)
      const pacing = quota.pacing
      if (pacing?.status === 'exhausted') {
        lines.push(t('paceExhausted'))
      } else if (pacing?.status === 'ok' && typeof pacing.factor === 'number') {
        const factor = pacing.factor
        const windowLabel = t(pacing.binding === 'weekly' ? 'windowWeek' : 'windowFive')
        let adviceKey = 'paceEven'
        if (factor < 0.5) adviceKey = 'paceVeryLow'
        else if (factor < 0.9) adviceKey = 'paceLow'
        else if (factor >= 1.5) adviceKey = 'paceVeryHigh'
        else if (factor > 1.1) adviceKey = 'paceHigh'
        lines.push(t('paceLine', {
          factor: factor.toFixed(2),
          window: windowLabel,
          advice: t(adviceKey),
        }))
      }
      if (typeof quota.resetCredits === 'number' && quota.resetCredits > 0) {
        lines.push(t('quotaCredits', { n: quota.resetCredits }))
      }
      if (quota.stale) lines.push(t('quotaStale', { age: formatElapsed(quota.ageMs, t) }))
      if (quota.error) lines.push(t('quotaRefreshFailed'))
      return lines.join('\n')
    }

    function InfoTip({ text, label, onOpen }) {
      const tipId = useId()
      const [open, setOpen] = useState(false)
      const [pos, setPos] = useState(null)
      const anchorRef = useRef(null)
      const bubbleRef = useRef(null)
      const timerRef = useRef(null)
      const hoverRef = useRef(false)
      const focusRef = useRef(false)

      const cancelTimer = useCallback(() => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
      }, [])
      const withdraw = useCallback(() => {
        cancelTimer()
        setOpen(false)
        setPos(null)
      }, [cancelTimer])
      const maybeWithdraw = useCallback(() => {
        if (!hoverRef.current && !focusRef.current) withdraw()
      }, [withdraw])
      const show = useCallback(() => {
        setOpen(true)
        onOpen?.()
      }, [onOpen])

      useEffect(() => cancelTimer, [cancelTimer])

      useEffect(() => {
        if (!open) return
        const anchor = anchorRef.current
        const bubble = bubbleRef.current
        if (!anchor || !bubble) return
        const place = () => {
          const a = anchor.getBoundingClientRect()
          const b = bubble.getBoundingClientRect()
          const margin = 12
          const gap = 8
          let top = a.top - gap - b.height
          if (top < margin) top = a.bottom + gap
          top = Math.max(margin, Math.min(top, window.innerHeight - margin - b.height))
          let left = a.left + a.width / 2 - b.width / 2
          left = Math.max(margin, Math.min(left, window.innerWidth - margin - b.width))
          setPos(prev => (prev && prev.left === left && prev.top === top ? prev : { left, top }))
        }
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        return () => {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
        }
      }, [open, text])

      const onPointerEnter = (event) => {
        if (event.pointerType === 'touch') return
        hoverRef.current = true
        cancelTimer()
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          if (hoverRef.current || focusRef.current) show()
        }, 300)
      }
      const onPointerLeave = () => {
        hoverRef.current = false
        cancelTimer()
        maybeWithdraw()
      }
      const onFocus = () => {
        focusRef.current = true
        cancelTimer()
        show()
      }
      const onBlur = () => {
        focusRef.current = false
        maybeWithdraw()
      }
      const onClick = (event) => {
        event.preventDefault()
        event.stopPropagation()
      }
      const onKeyDown = (event) => {
        if (event.key !== 'Escape' || !open) return
        event.stopPropagation()
        hoverRef.current = false
        focusRef.current = false
        withdraw()
      }

      const bubble = open ? createPortal(h('span', {
        ref: bubbleRef,
        id: tipId,
        role: 'tooltip',
        className: 'dsh-ce-tip',
        style: pos
          ? { left: pos.left + 'px', top: pos.top + 'px' }
          : { left: '-9999px', top: '-9999px', visibility: 'hidden' },
      }, text), document.body) : null

      return h(React.Fragment, null,
        h('button', {
          ref: anchorRef,
          type: 'button',
          className: 'dsh-ce-info',
          'aria-label': label,
          'aria-describedby': open ? tipId : undefined,
          onPointerEnter,
          onPointerLeave,
          onFocus,
          onBlur,
          onClick,
          onKeyDown,
        },
          h('svg', { viewBox: '0 0 12 12', width: 11, height: 11, 'aria-hidden': true, focusable: 'false' },
            h('circle', { cx: 6, cy: 6, r: 4.9, fill: 'none', stroke: 'currentColor', strokeWidth: 1.1 }),
            h('circle', { cx: 6, cy: 3.7, r: 0.65, fill: 'currentColor' }),
            h('path', { d: 'M6 5.3v3.2', fill: 'none', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round' }),
          ),
        ),
        bubble,
      )
    }

    function RootOption(props) {
      const { sessionId, t, locked, reportFailure } = props
      const initialCached = optionStateCache.get(sessionId) ?? null
      const [state, setState] = useState(initialCached)
      const [animate, setAnimate] = useState(initialCached !== null)
      const [error, setError] = useState('')
      const [pending, setPending] = useState(false)
      const [reloadToken, setReloadToken] = useState(0)
      const alive = useRef(true)
      const pendingRef = useRef(false)
      const refreshingRef = useRef(false)
      const generation = useRef(0)
      const advisorRef = useRef(null)
      const deciderRef = useRef(null)

      useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      useEffect(() => {
        const controller = new AbortController()
        const current = ++generation.current
        pendingRef.current = false
        setState(optionStateCache.get(sessionId) ?? null)
        setError('')
        setPending(false)
        readState(sessionId, controller.signal).then((next) => {
          optionStateCache.set(sessionId, next)
          if (alive.current && generation.current === current) setState(next)
        }, (cause) => {
          if (controller.signal.aborted) return
          if (alive.current && generation.current === current) {
            setError(t('loadFailed', { message: errorMessage(cause) }))
          }
        })
        return () => { controller.abort() }
      }, [sessionId, t, reloadToken])

      useEffect(() => {
        if (state === null || animate) return
        // Enable switch transitions only after the first real state has
        // painted, so a fresh mount never animates off → on.
        const frame = requestAnimationFrame(() => setAnimate(true))
        return () => cancelAnimationFrame(frame)
      }, [state, animate])

      const mutate = useCallback(async (patch) => {
        if (pendingRef.current) return
        pendingRef.current = true
        setPending(true)
        setError('')
        const current = ++generation.current
        try {
          const response = await fetch('/codex-expert/api/state', {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              'x-codex-expert': 'set',
            },
            body: JSON.stringify({ sessionId, ...patch }),
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || !payload?.ok) throw new Error(payload?.error || ('HTTP ' + response.status))
          optionStateCache.set(sessionId, payload.state)
          if (alive.current && generation.current === current) setState(payload.state)
        } catch (cause) {
          if (alive.current) {
            const message = t('saveFailed', { message: errorMessage(cause) })
            setError(message)
            reportFailure?.(message)
          }
        } finally {
          pendingRef.current = false
          if (alive.current) setPending(false)
        }
      }, [sessionId, t, reportFailure])

      const silentRefresh = useCallback(async () => {
        if (refreshingRef.current) return
        refreshingRef.current = true
        const current = generation.current
        try {
          const next = await readState(sessionId)
          optionStateCache.set(sessionId, next)
          if (alive.current && generation.current === current) setState(next)
        } catch {
          // Keep the last known state visible; the explicit Retry path reports errors.
        } finally {
          refreshingRef.current = false
        }
      }, [sessionId])

      useEffect(() => {
        const timer = setInterval(() => { void silentRefresh() }, 15000)
        return () => { clearInterval(timer) }
      }, [silentRefresh])

      const enabled = state?.enabled === true
      const available = state?.available !== false
      const loading = state === null && error === ''
      const switchDisabled = locked || pending || state === null || (!enabled && !available)
      const controlDisabled = locked || pending || state === null

      let body
      if (error) {
        body = h('div', { className: 'dsh-ce-caption dsh-ce-error', role: 'status' },
          h('span', null, error),
          h('button', {
            type: 'button', className: 'dsh-ce-retry', disabled: pending,
            onClick: () => { setReloadToken(value => value + 1) },
          }, t('retry')),
        )
      } else if (loading) {
        body = h('div', { className: 'dsh-ce-caption' }, t('loading'))
      } else if (!enabled) {
        body = available ? null : h('div', { className: 'dsh-ce-caption' }, t('unavailable', { tool: state.toolName }))
      } else {
        body = h(React.Fragment, null,
          h('div', { className: 'dsh-ce-modes' },
            h('span', { className: 'dsh-ce-modes-label' }, t('modeLabel')),
            h('span', {
              className: 'dsh-ce-seg', role: 'radiogroup', 'aria-label': t('modeGroup'),
              onKeyDown: (event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                event.preventDefault()
                event.stopPropagation()
                if (controlDisabled) return
                const next = state.mode === 'advisor' ? 'decider' : 'advisor'
                const ref = next === 'advisor' ? advisorRef : deciderRef
                ref.current?.focus()
                if (state.mode !== next) void mutate({ mode: next })
              },
            },
              h('button', {
                ref: advisorRef,
                type: 'button', role: 'radio', 'aria-checked': state.mode === 'advisor', tabIndex: state.mode === 'advisor' ? 0 : -1,
                'aria-disabled': controlDisabled || undefined, className: 'dsh-ce-seg-btn',
                onClick: () => {
                  if (controlDisabled) return
                  if (state.mode !== 'advisor') void mutate({ mode: 'advisor' })
                },
              }, t('modeAdvisor')),
              h('button', {
                ref: deciderRef,
                type: 'button', role: 'radio', 'aria-checked': state.mode === 'decider', tabIndex: state.mode === 'decider' ? 0 : -1,
                'aria-disabled': controlDisabled || undefined, className: 'dsh-ce-seg-btn',
                onClick: () => {
                  if (controlDisabled) return
                  if (state.mode !== 'decider') void mutate({ mode: 'decider' })
                },
              }, t('modeDecider')),
            ),
          ),
          available ? null : h('div', { className: 'dsh-ce-caption dsh-ce-error' }, t('unavailable', { tool: state.toolName })),
        )
      }

      const tipParts = [t('desc')]
      if (enabled && state) {
        tipParts.push(state.mode === 'decider' ? t('deciderHint') : t('advisorHint'))
      }
      if (state) {
        const quotaTip = buildQuotaTip(t, state.quota)
        if (quotaTip) tipParts.push(quotaTip)
      }
      const tipText = tipParts.join('\n\n')

      return h('div', { className: 'dsh-ce-root', 'data-codex-expert': enabled ? 'on' : 'off', 'data-animate': animate ? 'true' : 'false' },
        h('div', { className: 'dsh-ce-row' },
          h('span', { className: 'dsh-ce-label' },
            h('span', null, t('label')),
            h(InfoTip, { text: tipText, label: t('infoLabel'), onOpen: silentRefresh }),
          ),
          h('button', {
            type: 'button', role: 'switch', 'aria-checked': enabled, 'aria-label': t('label'),
            'aria-busy': pending || undefined, disabled: switchDisabled,
            className: 'dsh-ce-switch',
            onClick: () => { if (!switchDisabled) void mutate({ enabled: !enabled }) },
          }, h('span', { className: 'dsh-ce-thumb' })),
        ),
        body,
      )
    }

    function CodexExpertOption(props) {
      const addressedChild = props.useSession(snapshot => snapshot.subagent !== null)
      const listedChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent')
      if (addressedChild || listedChild) return null
      return h(RootOption, { ...props, key: props.sessionId })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-codex-expert', '')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'codex-expert: styles')
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'codex-expert: locales')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'codex-expert',
          order: 1,
          inject: (sessionId) => ({ sessionId, t }),
        }, CodexExpertOption))
      },
    }
  },
})
