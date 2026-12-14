// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localTZ } from '../lib/format.js'
import { setLang } from '../lib/i18n.js'
import { useStore } from '../store/useStore.js'
import BudBoostWeek, { weekOverview } from './BudBoostWeek.jsx'

const actions = vi.hoisted(() => ({ preview: vi.fn(), start: vi.fn(), pull: vi.fn(), api: vi.fn(), refresh: vi.fn() }))
vi.mock('../components/StartSheets.jsx', () => ({ previewSheet: actions.preview, startOrPreview: actions.start }))
vi.mock('../lib/api.js', async importOriginal => ({ ...await importOriginal(), api: actions.api }))
vi.mock('../store/useStore.js', async () => {
  const { create } = await import('zustand')
  return { useStore: create(() => ({ S: {}, pullState: actions.pull, refreshConfig: actions.refresh })) }
})

const routines = [
  { id: 'A', name: 'A', ex: [{ id: '0025', sets: 3 }] },
  { id: 'B', name: 'B', ex: [{ id: '0025', sets: 3 }] },
  { id: 'draft', name: 'Draft', ex: [] },
]
const today = '2026-12-04'
const contactSync = { server: 'https://app.test', status: 'ok' }
const plan = extra => ({
  routines, workouts: [], dayPlan: {}, week: { 5: ['A', 'B'], 6: ['draft'], 0: ['B'] },
  weekStart: 1, ...extra,
})

function AnalysisLocation() {
  return <p role="status">{useLocation().search}</p>
}

describe('BudBoost weekly overview', () => {
  it('counts only the selected week and opens the unfinished part of today’s plan', () => {
    const result = weekOverview(plan({ workouts: [
      { id: 'old', routineIds: ['B'], d: '2026-11-29' },
      { id: 'done', routineIds: ['A'], d: today },
      { id: 'future', routineIds: ['B'], d: '2026-12-05' },
    ] }), today)
    expect(result.sessions).toBe(1)
    expect(result.next).toMatchObject({ iso: today, routines: [routines[1]] })
    expect(result.progress.left).toBeGreaterThan(0)
  })

  it('skips an empty routine and shows the next day after today is completed', () => {
    const result = weekOverview(plan({ workouts: [{ id: 'done', routineIds: ['A', 'B'], d: today }] }), today)
    expect(result.next).toMatchObject({ iso: '2026-12-06', routines: [routines[1]] })
  })

  it('offers the next single session on a day with separately scheduled routines', () => {
    const apart = { weekApart: { 5: true } }
    expect(weekOverview(plan(apart), today).next.routines).toEqual([routines[0]])
    const workouts = [{ id: 'done', routineId: 'A', d: today }]
    expect(weekOverview(plan({ ...apart, workouts }), today).next.routines).toEqual([routines[1]])
  })

  it('respects an excused day and the future start of a coach plan using the supplied day', () => {
    const source = plan({
      week: { 5: 'B', 6: 'B' }, dayNotes: { [today]: { tag: 'travel' }, '2026-12-05': { tag: 'rest' } },
      queue: { ids: ['A'], startsOn: '2026-12-08', since: 1 },
    })
    const result = weekOverview(source, today)
    expect(result.restToday).toBe(true)
    expect(result.next).toEqual({ iso: '2026-12-08', routines: [routines[0]] })
  })
})

describe('next step on the weekly screen', () => {
  let host, root

  beforeEach(async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date(2026, 11, 4, 10, 0))
    actions.preview.mockClear()
    actions.start.mockClear()
    actions.pull.mockReset().mockResolvedValue(undefined)
    actions.api.mockReset()
    actions.refresh.mockReset().mockResolvedValue(undefined)
    await setLang('pt-BR')
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
  })

  function render(S, query = '', config = null, session = {}) {
    useStore.setState({ S, user: config ? { id: 'ana' } : null, config, ready: true, sync: null, tourSandbox: false, ...session })
    return act(async () => root.render(<MemoryRouter initialEntries={['/central' + query]}>
      <Routes>
        <Route path="/central" element={<BudBoostWeek />} />
        <Route path="/workout" element={<h1>Treino aberto</h1>} />
        <Route path="/plan" element={<h1>Plano aberto</h1>} />
        <Route path="/adapt-workout" element={<h1>Adaptação aberta</h1>} />
        <Route path="/buddy" element={<AnalysisLocation />} />
      </Routes>
    </MemoryRouter>))
  }
  const byButton = text => [...host.querySelectorAll('button')].find(element => element.textContent.trim() === text)
  const click = text => act(async () => byButton(text).click())
  const contactCard = title => [...host.querySelectorAll('h2')].find(h => h.textContent === title)?.closest('section')
  const removeContact = card => act(async () => card.querySelector('button').click())

  it('lets the owner revoke paused email and WhatsApp summaries without requesting a destination', async () => {
    let config = { signed_in: true, buddyProgressEmailCanRevoke: true, buddyProgressWhatsAppCanRevoke: true }
    actions.refresh.mockImplementation(async () => {
      useStore.setState({ config })
      return config
    })
    actions.api.mockImplementation(async path => {
      const field = path.includes('/email/') ? 'buddyProgressEmailCanRevoke' : 'buddyProgressWhatsAppCanRevoke'
      config = { ...config, [field]: false }
      return { ok: true }
    })
    await render(plan(), '', config, { sync: contactSync })
    const email = contactCard('Resumos por e-mail')
    const whatsapp = contactCard('Resumos por WhatsApp')
    for (const card of [email, whatsapp]) {
      expect(card.textContent).toContain('O envio está pausado.')
      expect(card.querySelector('input, form, a')).toBeNull()
    }
    expect(actions.api).not.toHaveBeenCalled()

    await removeContact(email)
    expect(email.querySelector('[role=status]').textContent).toContain('Vínculo de resumos por e-mail removido.')
    expect(email.querySelector('button')).toBeNull()
    expect(whatsapp.querySelector('button').textContent).toContain('Cancelar recebimento')
    await removeContact(whatsapp)
    expect(whatsapp.querySelector('[role=status]').textContent).toContain('Vínculo de resumos por WhatsApp removido.')
    expect(actions.api.mock.calls).toEqual([
      ['/api/buddy/progress/email/subscription', { method: 'DELETE' }],
      ['/api/buddy/progress/whatsapp/subscription', { method: 'DELETE' }],
    ])
    expect(actions.refresh).toHaveBeenCalledTimes(3)
  })

  it('refreshes configuration once when both previously available channels report a pause', async () => {
    const config = { signed_in: true, buddyProgressEmail: true, buddyProgressWhatsApp: true,
      buddyProgressEmailCanRevoke: true, buddyProgressWhatsAppCanRevoke: true }
    const paused = { signed_in: true, buddyProgressEmailCanRevoke: true, buddyProgressWhatsAppCanRevoke: true }
    const failures = []
    actions.api.mockImplementation(path => new Promise((_, reject) => {
      const channel = path.split('/').at(-1)
      failures.push(() => reject({ status: 404, data: { code: `buddy-progress-${channel}-unavailable` } }))
    }))
    let finishEntry
    actions.refresh.mockImplementationOnce(() => new Promise(resolve => { finishEntry = resolve })).mockImplementation(async () => {
      useStore.setState({ config: paused })
      return paused
    })
    await render(plan(), '', config, { sync: contactSync })
    expect(host.querySelector('.buddy-progress-email')).not.toBeNull()
    expect(host.querySelector('.buddy-progress-whatsapp')).not.toBeNull()
    expect(byButton('Cancelar recebimento')).toBeUndefined()
    expect(actions.refresh).toHaveBeenCalledOnce()

    await act(async () => { failures.forEach(fail => fail()) })
    expect(actions.refresh).toHaveBeenCalledOnce()
    await act(async () => { finishEntry(config) })
    expect(actions.refresh).toHaveBeenCalledTimes(2)
    expect(host.querySelector('.buddy-progress-email')).toBeNull()
    expect(host.querySelector('.buddy-progress-whatsapp')).toBeNull()
    expect(contactCard('Resumos por e-mail').textContent).toContain('Cancelar recebimento')
    expect(contactCard('Resumos por WhatsApp').textContent).toContain('Cancelar recebimento')
  })

  it('clears only the confirmed channel in the existing config when its refresh fails', async () => {
    const config = { signed_in: true, buddyProgressEmailCanRevoke: true, buddyProgressWhatsAppCanRevoke: true, otherCapability: true }
    actions.api.mockResolvedValue({ ok: true })
    actions.refresh.mockResolvedValueOnce(config).mockResolvedValueOnce(null)
    await render(plan(), '', config, { sync: contactSync })
    await removeContact(contactCard('Resumos por e-mail'))
    expect(useStore.getState().config).toEqual({ ...config, buddyProgressEmailCanRevoke: false })
    expect(contactCard('Resumos por e-mail').textContent).toContain('removido.')
    expect(contactCard('Resumos por WhatsApp').textContent).toContain('Cancelar recebimento')
  })

  it('keeps cancellation retryable after failure and ignores a success received after changing server or account', async () => {
    const config = { signed_in: true, buddyProgressEmailCanRevoke: true }
    actions.api.mockRejectedValueOnce({ status: 503, data: { email: 'test@example.test' } })
    let complete
    actions.api.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    await render(plan(), '', config, { sync: contactSync })
    const email = contactCard('Resumos por e-mail')
    await removeContact(email)
    expect(email.querySelector('[role=alert]').textContent).toContain('Tente novamente')
    expect(email.textContent).not.toContain('test@example.test')

    await removeContact(email)
    expect(email.querySelector('button').disabled).toBe(true)
    await act(async () => useStore.setState({ user: { id: 'bia' }, sync: { ...contactSync, server: 'https://other.test' }, config }))
    await act(async () => { complete({ ok: true }) })
    expect(contactCard('Resumos por e-mail').textContent).not.toContain('removido.')
    expect(contactCard('Resumos por e-mail').querySelector('button').disabled).toBe(false)
    expect(actions.refresh).toHaveBeenCalledTimes(2)
  })

  it('keeps paused controls off without a signed-in owner and during restored-copy or authentication gates', async () => {
    const config = { signed_in: false, buddyProgressEmailCanRevoke: true, buddyProgressWhatsAppCanRevoke: true }
    await render(plan(), '', config, { sync: contactSync })
    const signed = { ...config, signed_in: true }
    expect(byButton('Cancelar recebimento')).toBeUndefined()
    for (const state of [
      { user: null }, { user: { id: 'ana' }, sync: { ...contactSync, held: true, status: 'offline' } },
      { sync: { ...contactSync, auth: true, status: 'error' } }, { sync: contactSync, tourSandbox: true },
    ]) {
      await act(async () => useStore.setState({ config: signed, ...state }))
      expect(byButton('Cancelar recebimento')).toBeUndefined()
    }
    expect(actions.api).not.toHaveBeenCalled()
    expect(actions.refresh).not.toHaveBeenCalled()
  })

  it('shows actual sessions and the real goal separately, then starts only the pending routine', async () => {
    const workouts = [
      { id: 'w1', routineIds: ['A'], d: today },
      { id: 'w2', routineIds: [], d: today },
    ]
    await render(plan({ workouts, week: { 5: ['A', 'B'] } }))
    expect(host.textContent).toContain('2 treinos registrados')
    const progress = host.querySelector('[aria-label="Meta da semana"]')
    expect(progress.max).toBe(1)
    expect(progress.value).toBe(1)
    expect(document.getElementById(progress.getAttribute('aria-describedby')).textContent).toContain('sessão em aberto')
    await click('Iniciar treino de hoje')
    expect(actions.start).toHaveBeenCalledExactlyOnceWith(['B'])
    expect(actions.preview).not.toHaveBeenCalled()
  })

  it('updates the progress calendar by period and keeps days, sessions and recorded time separate', async () => {
    const workout = (id, d, minutes) => ({
      id, d, start: Date.parse(d + 'T12:00:00Z'), end: Date.parse(d + 'T12:00:00Z') + minutes * 60_000,
      entries: [{ id: '0025', sets: [{ done: true, w: 40 + minutes, r: 8 }] }],
    })
    const workouts = [
      workout('old', '2026-11-30', 25),
      workout('w1', today, 35),
      workout('w2', today, 20),
    ]
    await render(plan({ workouts, unit: 'kg' }))
    const report = host.querySelector('.buddy-progress')
    const value = label => [...report.querySelectorAll('dt')].find(element => element.textContent === label).nextElementSibling.textContent
    expect(value('Dias ativos')).toBe('2')
    expect(value('Sessões')).toBe('3')
    await click('Mês')
    expect(value('Dias ativos')).toBe('1')
    expect(value('Sessões')).toBe('2')
    expect(value('Tempo registrado')).toBe('55 min')
    expect(report.querySelector('select').value).toBe('0025')
    const day = report.querySelector('button[aria-label*="2 sessões"]')
    await act(async () => day.click())
    expect(report.querySelector('.buddy-progress-day-detail').textContent).toContain('2 sessões · 55 min')
    await click('Anterior')
    expect(value('Sessões')).toBe('1')
    expect(value('Tempo registrado')).toBe('25 min')
    await act(async () => useStore.setState({ S: plan({ workouts: workouts.slice(1) }) }))
    expect(value('Sessões')).toBe('0')
    expect(value('Tempo registrado')).toBe('–')
  })

  it('opens the closed month from a Buddy notification on the signed-in profile', async () => {
    await render(plan({ workouts: [
      { id: 'a', d: '2026-10-10' },
      { id: 'b', d: '2026-11-10' },
      { id: 'c', d: '2026-11-11' },
    ] }), '?period=month&start=2026-10-01')
    const report = host.querySelector('.buddy-progress')
    expect(byButton('Mês').getAttribute('aria-pressed')).toBe('true')
    expect(byButton('Do aviso').getAttribute('aria-pressed')).toBe('true')
    expect(report.querySelector('.buddy-progress-totals dd').textContent).toBe('1')
    await click('Anterior')
    expect(report.querySelector('.buddy-progress-totals dd').textContent).toBe('2')
  })

  it('refreshes a linked week and keeps its original start when the profile settings change', async () => {
    const initial = plan({ weekStart: 0 })
    const workouts = [{ id: 'a', d: '2026-11-29' }, { id: 'b', d: '2026-11-29' }]
    actions.pull.mockImplementationOnce(async () => useStore.setState({ S: { ...initial, workouts } }))

    await render(initial, '?period=week&start=2026-11-23', {})

    const report = host.querySelector('.buddy-progress')
    expect(byButton('Do aviso').getAttribute('aria-pressed')).toBe('true')
    expect([...report.querySelectorAll('.buddy-progress-totals dd')].slice(0, 2).map(node => node.textContent)).toEqual(['1', '2'])
    expect(actions.pull).toHaveBeenCalledOnce()
    await click('Atual')
    expect(actions.pull).toHaveBeenCalledOnce()
  })

  it('opens the exact selected month and device time zone without sending anything', async () => {
    await render(plan({ workouts: [{ id: 'a', d: today }, { id: 'b', d: '2026-11-10' }] }), '', {
      buddyProgressAnalysis: true, appAccess: { userId: 'ana', tier: 'essential', historyDays: null, expiresAt: Date.now() + 60_000 },
    })
    await click('Mês')
    await click('Anterior')
    expect(host.querySelector('.buddy-progress').textContent).toContain('Entender meu progresso')
    await click('Entender meu progresso')
    const params = new URLSearchParams(host.querySelector('[role=status]').textContent)
    expect(Object.fromEntries(params)).toEqual({ period: 'month', start: '2026-11-01', timeZone: localTZ() })
  })

  it('returns to the current month from a saved analysis', async () => {
    await render(plan({ workouts: [{ id: 'a', d: today }] }), '?period=month&start=2026-12-01&analysis=1')
    expect(byButton('Mês').getAttribute('aria-pressed')).toBe('true')
    expect(byButton('Da análise').getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.buddy-progress-totals dd').textContent).toBe('1')
  })

  it('retains the saved week if the profile now starts its weeks on another day', async () => {
    const workouts = [{ id: 'a', d: '2026-11-29' }, { id: 'b', d: '2026-11-30' }, { id: 'c', d: today }]
    await render(plan({ weekStart: 0, workouts }), '?period=week&start=2026-11-30&analysis=1')
    const report = host.querySelector('.buddy-progress')
    expect(byButton('Da análise').getAttribute('aria-pressed')).toBe('true')
    expect(report.querySelector('.buddy-progress-totals dd').textContent).toBe('2')
    await click('Atual')
    expect(report.querySelector('.buddy-progress-totals dd').textContent).toBe('3')
  })

  it('keeps an older weekly link anchored and shows only days inside the free history window', async () => {
    const workouts = [{ id: 'old', d: '2026-11-04' }, { id: 'visible', d: '2026-11-05' }]
    await render(plan({ workouts }), '?period=week&start=2026-11-02', {
      buddyProgressAnalysis: true, appAccess: { userId: 'ana', tier: 'free', historyDays: 30 },
    })
    const report = host.querySelector('.buddy-progress')
    expect(byButton('Do aviso').getAttribute('aria-pressed')).toBe('true')
    expect(report.querySelector('.buddy-progress-totals dd').textContent).toBe('1')
    expect(report.querySelectorAll('.buddy-progress-day').length).toBe(4)
    expect(report.textContent).toContain('últimos 30 dias de histórico')
    expect(useStore.getState().S.workouts).toEqual(workouts)
    expect(byButton('Entender meu progresso')).toBeUndefined()
  })

  it('opens the current week if a free account follows an earlier monthly link', async () => {
    const workouts = [
      { id: 'old-1', d: '2026-11-18' }, { id: 'old-2', d: '2026-11-24' }, { id: 'current', d: today },
    ]
    await render(plan({ workouts }), '?period=month&start=2026-11-01', {
      appAccess: { userId: 'ana', tier: 'free', historyDays: 30 },
    })
    const report = host.querySelector('.buddy-progress')
    expect(byButton('Mês')).toBeUndefined()
    expect(byButton('Do aviso')).toBeUndefined()
    expect(report.textContent).toContain('O Grátis inclui o resumo semanal')
    expect(report.querySelector('.buddy-progress-totals dd').textContent).toBe('1')
    expect(useStore.getState().S.workouts).toEqual(workouts)
  })

  it('returns to weekly when a paid cycle expires with the monthly view open', async () => {
    const paid = { userId: 'ana', tier: 'essential', historyDays: null, expiresAt: Date.now() + 60_000 }
    const start = Date.parse('2026-10-06T12:00:00Z')
    const workouts = [{ id: 'a', d: today }, { id: 'old', d: '2026-10-06', start, end: start + 36_000_000 }]
    await render(plan({ workouts }), '', { appAccess: paid })
    const marks = host.querySelector('section[aria-labelledby] h3')
    expect(marks?.textContent).toBe('Marcos pessoais')
    const card = marks.closest('section')
    const time = () => [...card.querySelectorAll('progress')].find(element => element.max === 36_000_000)
    expect(time()?.value).toBe(36_000_000)
    expect(card.textContent).toContain('Marco atingido')
    await click('Mês')
    expect(byButton('Mês').getAttribute('aria-pressed')).toBe('true')
    await click('Anterior')
    expect(time()?.value).toBe(36_000_000)
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(byButton('Mês')).toBeUndefined()
    expect(host.querySelector('.buddy-progress').textContent).toContain('O Grátis inclui o resumo semanal')
    expect(time()?.value).toBe(0)
    expect(card.textContent).toContain('Últimos 30 dias')
    expect(card.textContent).not.toContain('Marco atingido')
    await act(async () => useStore.setState({ config: { appAccess: { ...paid, expiresAt: Date.now() + 60_000 } } }))
    expect(byButton('Mês').getAttribute('aria-pressed')).toBe('true')
    expect(time()?.value).toBe(36_000_000)
  })

  it('falls back to the current week for invalid notification dates and unrelated query values', async () => {
    await render(plan({ workouts: [] }), '?period=month&start=2026-10-32&url=https://example.test')
    expect(byButton('Semana').getAttribute('aria-pressed')).toBe('true')
    expect(byButton('Do aviso')).toBeUndefined()
  })

  it('resumes an active workout ahead of any other recommendation', async () => {
    await render(plan({ active: { name: 'Treino de pernas' } }))
    expect(host.textContent).toContain('Treino de pernas')
    await click('Retomar treino')
    expect(host.textContent).toContain('Treino aberto')
    expect(actions.start).not.toHaveBeenCalled()
  })

  it('keeps an explicit rest day and opens the future plan in preview', async () => {
    await render(plan({ dayPlan: { [today]: 'rest' } }))
    expect(host.textContent).toContain('O descanso de hoje está mantido.')
    expect(byButton('Iniciar treino de hoje')).toBeUndefined()
    await click('Ver treino sugerido')
    expect(actions.preview).toHaveBeenCalledExactlyOnceWith(['B'])
    expect(actions.start).not.toHaveBeenCalled()
  })

  it('previews a ready routine without a date and offers the plan when only drafts exist', async () => {
    await render(plan({ week: {}, routines: [routines[0]] }))
    expect(host.textContent).toContain('Sem meta semanal definida.')
    await click('Ver treino sugerido')
    expect(actions.preview).toHaveBeenCalledExactlyOnceWith(['A'])

    await act(async () => useStore.setState({ S: plan({ week: {}, routines: [routines[2]] }) }))
    expect(host.textContent).toContain('Monte sua primeira rotina')
    await click('Abrir meu plano')
    expect(host.textContent).toContain('Plano aberto')
    expect(actions.start).not.toHaveBeenCalled()
  })

  it('does not suggest an unscheduled workout when a coach plan is waiting to start', async () => {
    await render(plan({ week: {}, queue: { ids: ['A'], since: 1, startsOn: '2026-12-15' } }))
    expect(byButton('Ver treino sugerido')).toBeUndefined()
    await click('Abrir meu plano')
    expect(host.textContent).toContain('Plano aberto')
    expect(actions.start).not.toHaveBeenCalled()
  })

  it('refreshes local status at midnight and at the end of a reminder pause without editing the profile', async () => {
    vi.setSystemTime(new Date(2026, 11, 6, 23, 50))
    const S = plan({
      week: { 0: 'B', 1: 'A' }, workouts: [{ id: 'done', routineIds: ['B'], d: '2026-12-06' }],
      reminder: { on: true, time: '09:15' },
      reminderPolicy: { pauseUntil: new Date(2026, 11, 7, 0, 5).getTime() },
    })
    await render(S)
    expect(host.textContent).toContain('1 treino registrado')
    expect(host.querySelector('[role="status"]').textContent).toContain('Pausados até')

    await act(async () => vi.advanceTimersByTime(10 * 60_000))
    expect(host.textContent).toContain('0 treinos registrados')
    expect(host.querySelector('[role="status"]').textContent).toContain('Pausados até')
    await click('Iniciar treino de hoje')
    expect(actions.start).toHaveBeenCalledExactlyOnceWith(['A'])

    await act(async () => vi.advanceTimersByTime(5 * 60_000))
    expect(host.querySelector('[role="status"]').textContent).toBe('09:15')
    expect(useStore.getState().S).toBe(S)
  })
})
