// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ChallengeWeekly from './ChallengeWeekly.jsx'

const mocks = vi.hoisted(() => ({ api: vi.fn(), apiBlob: vi.fn(), account: null }))
vi.mock('../lib/api.js', () => ({ api: mocks.api, apiBlob: mocks.apiBlob, appBase: () => '/', remoteAuth: () => null }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn() }))
vi.mock('../store/useStore.js', () => ({ useStore: selector => selector({ user: mocks.account, S: { workouts: [] } }) }))
const { default: BudBoostChallenges } = await import('./BudBoostChallenges.jsx')

const me = { id: 'user-qa', name: 'Ana' }
const peer = { id: 'peer-qa', name: 'Rita' }
const challenge = { id: 'group-qa', title: 'Turma da manhã', rules: 'Treine em grupo.', startDate: '2026-11-01',
  endDate: '2026-12-31', today: '2026-12-08', timeZone: 'America/Belem', organizer: peer, memberCount: 2, phase: 'open' }
const limits = { photoBytes: 1048576, maxDays: 90, maxMembers: 100 }
const data = { challenge, checkins: [], ranking: [], relationships: { following: [], blocked: [] }, nextOffset: null }
const currentWeek = '2026-12-07'
const fromPush = '2026-11-30'
const oldWeek = '2026-11-09'
const recap = { weekStart: fromPush, weekEnd: '2026-12-06', timeZone: challenge.timeZone, hasCollectiveMilestone: true,
  previousWeekStart: oldWeek, nextWeekStart: currentWeek, totalCheckins: 1,
  checkins: [{ checkinId: 'visible-checkin', user: peer, day: '2026-12-04', debut: true, durationSeconds: 3720, privateNote: 'Segredo da conta' }] }
const empty = { weekStart: currentWeek, weekEnd: '2026-12-13', timeZone: challenge.timeZone,
  previousWeekStart: fromPush, nextWeekStart: null, totalCheckins: 0, checkins: [], hasCollectiveMilestone: false }
const lookup = week => `/api/challenges/weekly?id=${challenge.id}&weekStart=${week}`
const route = `/desafios?id=${challenge.id}`
let host, root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  mocks.account = me
  mocks.api.mockImplementation(async (url) => {
    if (url === '/api/challenges') return { challenges: [challenge], limits }
    if (url === `/api/challenges/detail?id=${challenge.id}`) return data
    if (url === lookup(currentWeek)) return empty
    if (url === lookup(fromPush)) return recap
    if (url === lookup(oldWeek)) return { ...empty, weekStart: oldWeek, weekEnd: '2026-11-15', nextWeekStart: fromPush }
    if (url.startsWith('/api/challenges/checkin?')) return { checkin: { id: 'visible-checkin', user: peer, day: '2026-12-04', status: 'approved', shareWithGroup: true, debut: true,
      social: { reactionCounts: { like: 0, cheer: 0, together: 0 }, commentCount: 0, myReaction: null } } }
    if (url.startsWith('/api/challenges/comments?')) return { comments: [], nextOffset: null }
    throw new Error(`Unexpected request: ${url}`)
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

const render = url => act(async () => { root.render(<MemoryRouter initialEntries={[url]}><BudBoostChallenges /></MemoryRouter>) })
const aria = label => host.querySelector(`button[aria-label="${label}"]`)
const byText = text => [...host.querySelectorAll('button')].find(button => button.textContent.trim() === text)
const click = button => act(async () => { button.click() })

it('starts from the challenge calendar and shows the empty week and feed shortcut', async () => {
  await render(route)
  expect(mocks.api).toHaveBeenCalledWith(lookup(currentWeek))
  expect(host.textContent).toContain('Nenhum destaque nesta semana.')
  expect(aria('Próxima semana').disabled).toBe(true)
  await click(byText('Abrir feed'))
  expect(document.activeElement?.textContent).toBe('Check-ins')
  await click(aria('Semana anterior'))
  expect(mocks.api).toHaveBeenCalledWith(lookup(fromPush))
  expect(host.textContent).toContain('A turma atingiu a meta coletiva nesta semana.')
})

it('opens the advertised week and requests the selected publication through its authenticated route', async () => {
  await render(`${route}&aba=atividade&semana=${fromPush}`)
  expect(mocks.api).toHaveBeenCalledWith(lookup(fromPush))
  expect(mocks.api).not.toHaveBeenCalledWith(lookup(currentWeek))
  expect(host.textContent).toContain('1 check-in compartilhado')
  expect(host.querySelector('.challenge-weekly .challenge-debut')?.textContent).toBe('Estreia no desafio')
  expect(host.textContent).not.toContain('Segredo da conta')
  expect(mocks.apiBlob).not.toHaveBeenCalled()
  await click(aria('Abrir check-in de Rita'))
  expect(mocks.api).toHaveBeenCalledWith(`/api/challenges/checkin?id=${challenge.id}&checkinId=visible-checkin`)
  expect(host.textContent).toContain('Check-in do resumo')
  expect(byText('Boa estreia! 0')).toBeDefined()
  await click(aria('Semana anterior'))
  expect(mocks.api).toHaveBeenCalledWith(lookup(oldWeek))
  expect(host.textContent).not.toContain('Check-in do resumo')
  expect(host.querySelector('.challenge-weekly .challenge-debut')).toBeNull()
})

it('uses the shared shortcut in the weekly recap and mirrors a changed or cleared feed reaction', async () => {
  const social = { myReaction: 'cheer', reactionCounts: { like: 0, cheer: 1, together: 0 }, commentCount: 0 }
  const data = { ...recap, checkins: [{ ...recap.checkins[0], myReaction: null }] }
  const onReaction = vi.fn()
  const openCheckin = vi.fn()
  const show = updates => act(async () => root.render(<ChallengeWeekly challengeId={challenge.id} currentWeek={currentWeek}
    weekStart={fromPush} result={{ data }} onReaction={onReaction} reactionUpdates={updates} openCheckin={openCheckin} />))
  await show()
  mocks.api.mockResolvedValueOnce({ social })
  await click(aria('Boa! para Rita'))
  expect(mocks.api).toHaveBeenCalledTimes(1)
  const [path, options] = mocks.api.mock.calls[0]
  expect(path).toBe('/api/challenges/reaction')
  expect(JSON.parse(options.body)).toEqual({ id: challenge.id, checkinId: 'visible-checkin', reaction: 'cheer', onlyIfAbsent: true })
  expect(onReaction).toHaveBeenCalledExactlyOnceWith('visible-checkin', social)
  expect(host.textContent).toContain('Incentivo registrado.')
  expect(aria('Boa! para Rita')).toBeNull()

  await show(new Map([['visible-checkin', { ...social, myReaction: 'like' }]]))
  expect(host.textContent).toContain('Você já reagiu')
  expect(host.textContent).not.toContain('Incentivo registrado.')
  await show(new Map([['visible-checkin', { ...social, myReaction: null }]]))
  expect(aria('Boa! para Rita')).not.toBeNull()
  expect(host.textContent).not.toContain('Você já reagiu')
  await click(aria('Ver comentários do check-in de Rita'))
  expect(openCheckin).toHaveBeenCalledExactlyOnceWith('visible-checkin', fromPush)
})

it('opens the selected eligible weekly check-in directly into comments', async () => {
  const original = mocks.api.getMockImplementation()
  mocks.api.mockImplementation((url, options) => url === lookup(fromPush)
    ? Promise.resolve({ ...recap, checkins: [{ ...recap.checkins[0], myReaction: 'like' }] }) : original(url, options))
  await render(`${route}&aba=atividade&semana=${fromPush}`)
  expect(aria('Boa! para Rita')).toBeNull()
  expect(host.textContent).toContain('Você já reagiu')
  await click(aria('Ver comentários do check-in de Rita'))
  expect(mocks.api).toHaveBeenCalledWith(`/api/challenges/checkin?id=${challenge.id}&checkinId=visible-checkin`)
  expect(mocks.api.mock.calls.some(([url]) => url.startsWith('/api/challenges/comments?'))).toBe(true)
  expect(host.textContent).toContain('Check-in do resumo')
})

it('uses the current week if the link has an invalid calendar day', async () => {
  await render(`${route}&aba=atividade&semana=2026-02-30`)
  expect(mocks.api).toHaveBeenCalledWith(lookup(currentWeek))
  expect(mocks.api).not.toHaveBeenCalledWith(lookup('2026-02-30'))
})

it('keeps the feed accessible when the requested week is unavailable', async () => {
  const original = mocks.api.getMockImplementation()
  mocks.api.mockImplementation((url, options) => url === lookup(fromPush)
    ? Promise.reject(Object.assign(new Error('Data inválida.'), { status: 400 })) : original(url, options))
  await render(`${route}&aba=atividade&semana=${fromPush}`)
  expect(host.textContent).toContain('Essa semana não está disponível neste desafio.')
  await click(byText('Ver semana atual'))
  expect(host.textContent).toContain('Nenhum destaque nesta semana.')
})

it('does not load the photo or conversation when the linked publication was withdrawn after the recap', async () => {
  const original = mocks.api.getMockImplementation()
  mocks.api.mockImplementation((url, options) => url.startsWith('/api/challenges/checkin?')
    ? Promise.reject(Object.assign(new Error('Check-in indisponível.'), { status: 404 })) : original(url, options))
  await render(`${route}&aba=atividade&semana=${fromPush}`)
  await click(aria('Abrir check-in de Rita'))
  expect(host.textContent).toContain('Esta atividade não está mais disponível no desafio.')
  expect(mocks.api.mock.calls.some(([url]) => url.startsWith('/api/challenges/comments?'))).toBe(false)
  expect(mocks.apiBlob).not.toHaveBeenCalled()
})
