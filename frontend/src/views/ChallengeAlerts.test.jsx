// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../components/CommunityRules.jsx', () => ({ publishWithRules: publish => publish(() => {}), CommunityRulesButton: () => null }))
import ChallengeAlerts from './ChallengeAlerts.jsx'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api }))

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const item = { id: 'alert-a', kind: 'comment', checkinId: 'photo-a', actor: 'Ana', text: 'Comentou no seu check-in.', read: false, createdAt: 1796467200000 }
const initial = { delivery: 'off', browserReady: true, unreadCount: 1, nextOffset: null,
  items: [item], achievements: [{ key: 'days7', label: '7 dias de treino', shared: false }] }
const kinds = ['checkin-approved', 'achievement', 'reaction', 'comment']
const checkin = { ...item, kind: 'checkin-approved', text: 'Compartilhou um check-in aprovado.', myReaction: null }
let container, root

beforeEach(() => {
  api.mockReset()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove() })

async function render(openActivity = vi.fn(), challengeId = 'group-a', props = {}) {
  await act(async () => root.render(<ChallengeAlerts challengeId={challengeId} openActivity={openActivity} {...props} />))
}

const pushInputs = () => [...container.querySelectorAll('.challenge-push-kinds input[type="checkbox"]')]
const weeklyInput = () => container.querySelector('.challenge-weekly-opt-in input')
const button = label => [...container.querySelectorAll('button')].find(node => node.textContent.trim() === label)
async function select(id, value) {
  await act(async () => {
    const node = container.querySelector(`#${id}`)
    node.value = value
    node.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

it('marks the visible alert read before opening a check-in', async () => {
  api.mockResolvedValueOnce(initial).mockResolvedValueOnce({ ok: true })
  const open = vi.fn()
  await render(open)
  await act(async () => container.querySelector('.challenge-alert').click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/read', {
    method: 'POST', body: JSON.stringify({ id: 'group-a', alertId: 'alert-a' })
  })
  expect(open).toHaveBeenCalledWith({ checkinId: 'photo-a' })
})

it('sends one shortcut at a time and preserves a reaction returned after retrying a network failure', async () => {
  let loseResponse
  const onReaction = vi.fn()
  const social = { myReaction: 'like', reactionCounts: { like: 1, cheer: 0, together: 0 }, commentCount: 0 }
  api.mockResolvedValueOnce({ ...initial, items: [checkin] })
    .mockImplementationOnce(() => new Promise((_, reject) => { loseResponse = reject }))
    .mockResolvedValueOnce({ social })
  await render(vi.fn(), 'group-a', { onReaction })
  const shortcut = button('Boa!')
  await act(async () => { shortcut.click(); shortcut.click() })
  expect(api).toHaveBeenCalledTimes(2)
  expect(button('Enviando…').disabled).toBe(true)
  await act(async () => loseResponse(new Error('Offline')))
  expect(container.querySelector('.challenge-checkin-actions [role="alert"]').textContent).toMatch(/Tente novamente/)
  await act(async () => button('Boa!').click())
  for (const [url, options] of api.mock.calls.slice(1)) {
    expect(url).toBe('/api/challenges/reaction')
    expect(options.method).toBe('POST')
    expect(JSON.parse(options.body)).toEqual({ id: 'group-a', checkinId: 'photo-a', reaction: 'cheer', onlyIfAbsent: true })
  }
  expect(onReaction).toHaveBeenCalledExactlyOnceWith('photo-a', social)
  expect(button('Boa!')).toBeUndefined()
  expect(container.textContent).toContain('Sua reação anterior foi mantida.')
  expect(container.textContent).toContain('Você já reagiu')
})

it('shows comments as a separate action on eligible check-in notices, including when a reaction already exists', async () => {
  const other = { ...item, id: 'alert-b', kind: 'checkin-approved', checkinId: 'photo-b' }
  api.mockResolvedValueOnce({ ...initial, items: [{ ...checkin, myReaction: 'cheer' }, other, { ...item, id: 'alert-c', myReaction: null }] })
    .mockResolvedValueOnce({ ok: true })
  const open = vi.fn()
  await render(open, 'group-a', { reactionUpdates: new Map([['photo-b', { myReaction: null }]]) })
  expect(button('Boa!')).toBeUndefined()
  expect(container.querySelectorAll('.challenge-checkin-actions')).toHaveLength(1)
  expect(container.querySelector('.challenge-alert .challenge-checkin-actions')).toBeNull()
  await act(async () => button('Ver comentários').click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/read', {
    method: 'POST', body: JSON.stringify({ id: 'group-a', alertId: 'alert-a' })
  })
  expect(open).toHaveBeenCalledExactlyOnceWith({ checkinId: 'photo-a' })
})

it('disables stale shortcuts withdrawn by the server without retrying the write', async () => {
  api.mockResolvedValueOnce({ ...initial, items: [checkin] }).mockRejectedValueOnce({ status: 404 })
  await render()
  await act(async () => button('Boa!').click())
  expect(button('Boa!')).toBeUndefined()
  expect(button('Ver comentários')).toBeUndefined()
  expect(container.querySelector('.challenge-checkin-actions [role="alert"]').textContent).toContain('Este check-in não está mais disponível.')
  expect(api).toHaveBeenCalledTimes(2)
})

it('opens the activity feed after marking a collective milestone without an actor or timestamp', async () => {
  const milestone = { id: 'milestone-a', kind: 'collective-milestone', text: 'O grupo atingiu a meta coletiva.', read: false }
  api.mockResolvedValueOnce({ ...initial, items: [milestone] }).mockResolvedValueOnce({ ok: true })
  const open = vi.fn()
  await render(open)
  expect(container.querySelector('.challenge-alert time, .challenge-alert strong')).toBeNull()
  await act(async () => container.querySelector('.challenge-alert').click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/read', {
    method: 'POST', body: JSON.stringify({ id: 'group-a', alertId: 'milestone-a' })
  })
  expect(open).toHaveBeenCalledWith({ section: 'feed' })
})

it.each(['pair-invite', 'pair-cheer'])('opens the private pair from a %s notice', async kind => {
  const pairAlert = { ...item, kind, checkinId: undefined }
  api.mockResolvedValueOnce({ ...initial, items: [pairAlert] }).mockResolvedValueOnce({ ok: true })
  const open = vi.fn()
  await render(open)
  await act(async () => container.querySelector('.challenge-alert').click())
  expect(open).toHaveBeenCalledWith({ section: 'pair' })
})

it('keeps the user in the inbox if an alert is no longer visible', async () => {
  api.mockResolvedValueOnce(initial).mockRejectedValueOnce({ status: 404, message: 'Desafio ou aviso indisponível.' })
  const open = vi.fn()
  await render(open)
  await act(async () => container.querySelector('.challenge-alert').click())
  expect(open).not.toHaveBeenCalled()
  expect(container.querySelector('[role="alert"]').textContent).toMatch(/indisponível/)
})

it('makes sharing explicit and disables external delivery choices without a browser', async () => {
  api.mockResolvedValueOnce({ ...initial, browserReady: false }).mockResolvedValueOnce({
    ...initial, browserReady: false, achievements: [{ ...initial.achievements[0], shared: true }]
  })
  await render()
  expect(container.querySelector('option[value="daily"]').disabled).toBe(true)
  expect(api).toHaveBeenCalledTimes(1)
  await act(async () => container.querySelector('[aria-label="Compartilhar 7 dias de treino"]').click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/share', {
    method: 'POST', body: JSON.stringify({ id: 'group-a', achievement: 'days7' })
  })
  expect(container.textContent).toContain('Compartilhada')
})

it('keeps the legacy frequency control when the API omits push categories', async () => {
  api.mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...initial, delivery: 'daily' })
  await render()
  expect(pushInputs()).toHaveLength(0)
  await act(async () => {
    const select = container.querySelector('select')
    select.value = 'daily'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', delivery: 'daily' })
  })
  expect(container.querySelector('select').value).toBe('daily')
  expect(pushInputs()).toHaveLength(0)
  expect(container.querySelector('#challenge-news-audience')).toBeNull()
  expect(weeklyInput()).toBeNull()
})

it('saves the weekly reminder without changing regular browser delivery', async () => {
  const model = { ...initial, weeklySummary: false }
  api.mockResolvedValueOnce(model).mockResolvedValueOnce({ ...model, weeklySummary: true })
  await render()
  expect(weeklyInput().checked).toBe(false)
  expect(weeklyInput().labels[0].textContent.trim()).toBe('Receber o resumo semanal')
  await act(async () => weeklyInput().click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', weeklySummary: true })
  })
  expect(weeklyInput().checked).toBe(true)
  expect(container.querySelector('select').value).toBe('off')
  expect(container.querySelector('[role="status"]').textContent).toBe('Aviso semanal ativado.')
})

it('allows opting out of the weekly reminder after the browser subscription is lost', async () => {
  const model = { ...initial, browserReady: false, weeklySummary: true }
  api.mockResolvedValueOnce(model).mockResolvedValueOnce({ ...model, weeklySummary: false })
  await render()
  expect(weeklyInput().disabled).toBe(false)
  await act(async () => weeklyInput().click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', weeklySummary: false })
  })
  expect(weeklyInput().checked).toBe(false)
  expect(weeklyInput().disabled).toBe(true)
})

it('retains the confirmed weekly reminder setting after the save fails', async () => {
  api.mockResolvedValueOnce({ ...initial, weeklySummary: false }).mockRejectedValueOnce({ status: 409,
    message: 'Ative as notificações em um navegador, nas configurações do BudBoost.' })
  await render()
  await act(async () => weeklyInput().click())
  expect(weeklyInput().checked).toBe(false)
  expect(container.querySelector('[role="alert"]').textContent).toMatch(/Ative as notificações/)
})

it('keeps the browser frequency when expanding news and offers the daily digest as an explicit choice', async () => {
  const model = { ...initial, delivery: 'immediate', newsAudience: 'following', newsPeople: [] }
  api.mockResolvedValueOnce(model)
    .mockResolvedValueOnce({ ...model, newsAudience: 'group' })
    .mockResolvedValueOnce({ ...model, newsAudience: 'group', delivery: 'daily' })
  await render()
  expect(container.querySelector('#challenge-news-digest').textContent).toContain('resumo diário')
  expect([...container.querySelector('#challenge-news-audience').options].map(option => option.textContent)).toEqual([
    'Quem eu sigo', 'Toda a turma', 'Só interações comigo'
  ])
  await select('challenge-news-audience', 'group')
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', newsAudience: 'group' })
  })
  expect(container.querySelector('.challenge-alert')).not.toBeNull()
  expect(container.querySelector('option[value="immediate"]').selected).toBe(true)
  await act(async () => button('Usar resumo diário').click())
  expect(api).toHaveBeenNthCalledWith(3, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', delivery: 'daily' })
  })
  expect(container.querySelector('option[value="daily"]').selected).toBe(true)
  expect(button('Usar resumo diário')).toBeUndefined()
})

it('silences and reactivates a specific colleague privately without requiring browser push', async () => {
  const newsPeople = [{ id: 'bia', name: 'Bia', muted: false }, { id: 'ana', name: 'Ana', muted: false }]
  const model = { ...initial, browserReady: false, newsAudience: 'group', newsPeople }
  api.mockResolvedValueOnce(model)
    .mockResolvedValueOnce({ ...model, newsPeople: [newsPeople[0], { ...newsPeople[1], muted: true }] })
    .mockResolvedValueOnce(model)
  await render()
  expect(button('Silenciar novidades').disabled).toBe(true)
  expect(button('Usar resumo diário')).toBeUndefined()
  await select('challenge-mute-person', 'ana')
  await act(async () => button('Silenciar novidades').click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', mute: { userId: 'ana', muted: true } })
  })
  expect(container.querySelector('#challenge-mute-person').value).toBe('ana')
  expect(container.querySelector('#challenge-mute-person option[value="ana"]').textContent).toBe('Ana (silenciado)')
  await act(async () => button('Voltar a receber novidades').click())
  expect(api).toHaveBeenNthCalledWith(3, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', mute: { userId: 'ana', muted: false } })
  })
  expect(container.querySelector('#challenge-mute-person option[value="ana"]').textContent).toBe('Ana')
})

it('keeps the confirmed news settings and colleague selection when a save fails', async () => {
  const model = { ...initial, newsAudience: 'group', newsPeople: [{ id: 'ana', name: 'Ana', muted: false }] }
  api.mockResolvedValueOnce(model).mockRejectedValueOnce(new Error('offline'))
  await render()
  await select('challenge-mute-person', 'ana')
  await act(async () => button('Silenciar novidades').click())
  expect(container.querySelector('#challenge-news-audience').value).toBe('group')
  expect(container.querySelector('#challenge-mute-person').value).toBe('ana')
  expect(button('Silenciar novidades').disabled).toBe(false)
  expect(container.querySelector('[role="alert"]').textContent).toMatch(/Não foi possível atualizar os avisos/)
})

it('saves only categories in canonical order and keeps the paginated inbox and frequency', async () => {
  const model = { ...initial, delivery: 'daily', pushKinds: kinds, nextOffset: 20 }
  const older = { ...item, id: 'alert-b', kind: 'achievement', text: 'Uma conquista anterior.' }
  const selection = ['checkin-approved', 'achievement', 'comment']
  api.mockResolvedValueOnce(model)
    .mockResolvedValueOnce({ ...model, items: [older], nextOffset: null })
    .mockResolvedValueOnce({ ...model, pushKinds: selection })
  await render()

  const inputs = pushInputs()
  expect(inputs.map(input => input.labels[0].textContent.trim())).toEqual(['Check-ins', 'Conquistas', 'Curtidas e incentivos', 'Comentários'])
  expect(inputs.every(input => input.checked && input.tabIndex === 0)).toBe(true)
  expect(container.querySelector('.challenge-push-kinds legend').textContent).toBe('Tipos de aviso')

  const more = [...container.querySelectorAll('button')].find(button => button.textContent === 'Mais avisos')
  await act(async () => more.click())
  await act(async () => pushInputs()[2].click())
  expect(api).toHaveBeenNthCalledWith(3, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', pushKinds: selection })
  })
  expect(pushInputs().map(input => input.checked)).toEqual([true, true, false, true])
  expect(container.querySelector('select').value).toBe('daily')
  expect(container.querySelectorAll('.challenge-alert')).toHaveLength(2)
  expect(container.querySelector('[role="status"]').textContent).toBe('Tipos de aviso salvos.')
})

it('can turn off all categories without a registered browser or removing the inbox', async () => {
  const model = { ...initial, browserReady: false, pushKinds: ['comment'] }
  api.mockResolvedValueOnce(model).mockResolvedValueOnce({ ...model, pushKinds: [] })
  await render()
  expect(container.querySelector('option[value="immediate"]').disabled).toBe(true)
  expect(container.querySelector('.challenge-push-kinds').disabled).toBe(false)
  await act(async () => pushInputs()[3].click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/preference', {
    method: 'PATCH', body: JSON.stringify({ id: 'group-a', pushKinds: [] })
  })
  expect(pushInputs().map(input => input.checked)).toEqual([false, false, false, false])
  expect(container.querySelectorAll('.challenge-alert')).toHaveLength(1)
  expect(container.querySelector('select').value).toBe('off')
})

it('keeps the confirmed preference after a failed save and announces the error', async () => {
  let rejectSave
  const pending = new Promise((_resolve, reject) => { rejectSave = reject })
  api.mockResolvedValueOnce({ ...initial, pushKinds: ['achievement'] }).mockReturnValueOnce(pending)
  await render()
  await act(async () => pushInputs()[0].click())
  expect(container.querySelector('.challenge-push-kinds').disabled).toBe(true)
  await act(async () => rejectSave(new Error('offline')))
  expect(container.querySelector('.challenge-push-kinds').disabled).toBe(false)
  expect(pushInputs().map(input => input.checked)).toEqual([false, true, false, false])
  expect(container.querySelector('[role="alert"]').textContent).toMatch(/Não foi possível atualizar os avisos/)
})

it('discards a slow category update after changing challenges', async () => {
  let finishSave
  const pending = new Promise(resolve => { finishSave = resolve })
  api.mockResolvedValueOnce({ ...initial, pushKinds: kinds }).mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ ...initial, pushKinds: ['comment'] })
  await render()
  await act(async () => pushInputs()[3].click())
  await render(vi.fn(), 'group-b')
  await act(async () => finishSave({ ...initial, pushKinds: kinds.slice(0, 3) }))
  expect(api.mock.calls[2][0]).toBe('/api/challenges/alerts?id=group-b&offset=0')
  expect(pushInputs().map(input => input.checked)).toEqual([false, false, false, true])
  expect(container.querySelector('[role="status"]')).toBeNull()
})
