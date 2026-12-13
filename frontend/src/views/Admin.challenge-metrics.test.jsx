// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Admin from './Admin.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ load: vi.fn(), users: vi.fn(), user: null, brand: true, challenges: true, owner: true, server: '' }))
vi.mock('../lib/brand.js', async original => ({ ...await original(), get BUD_BRANDING() { return mocks.brand } }))
vi.mock('../lib/api.js', () => ({
  api: (path, options) => {
    if (path === '/api/admin/challenge-metrics') return mocks.load(options)
    if (path === '/api/admin/users') return mocks.users()
    return Promise.resolve({ invites: [], rows: [] })
  },
  apiBlob: vi.fn(),
}))
vi.mock('../store/useStore.js', () => {
  const snap = () => ({ user: mocks.user, sync: { server: mocks.server }, config: { challenges: { enabled: mocks.challenges } }, S: {} })
  const useStore = selector => selector ? selector(snap()) : snap()
  useStore.getState = snap
  return { useStore }
})
vi.mock('../store/useUI.js', () => ({ useUI: selector => selector({ openSheet: () => {}, toast: () => {} }) }))
vi.mock('react-router-dom', () => ({ useNavigate: () => () => {}, useLocation: () => ({ state: null }) }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn() }))
vi.mock('./AdminCoach.jsx', () => ({ default: () => null }))
vi.mock('./AdminCommunity.jsx', () => ({ default: () => null }))
vi.mock('./AdminChallengeModeration.jsx', () => ({ default: () => null }))

const report = {
  generatedAt: Date.parse('2026-12-14T01:30:00Z'),
  participation: { memberships: 12, joinedByInvite: 7, withApprovedCheckin: 5 },
  completion: { eligible: 4, reached: 0 },
  rejectedPhotos: 0,
  engagement: { replies: 6, encouragements: null, peopleWithMutes: 0 },
}

let host, root
const render = () => act(async () => { root.render(<Admin />) })
const section = () => [...host.querySelectorAll('section')].find(el => el.querySelector('h2')?.textContent === 'Indicadores dos Desafios')
const consult = () => act(async () => { section().querySelector('button').click() })
const value = label => [...section().querySelectorAll('dt')].find(el => el.textContent === label)?.nextElementSibling.textContent
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(15_000) })

beforeEach(() => {
  vi.useFakeTimers()
  mocks.brand = true
  mocks.challenges = true
  mocks.owner = true
  mocks.user = { id: 'o1', name: 'Owner', admin: true }
  mocks.server = 'https://first.test'
  mocks.users.mockReset().mockImplementation(() => Promise.resolve({ users: [{ ...mocks.user, owner: mocks.owner }] }))
  mocks.load.mockReset().mockResolvedValue(report)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

it('loads only on its own control and distinguishes a zero result from a suppressed sample', async () => {
  await render()
  expect(section().previousElementSibling.querySelector('h2').textContent).toBe('Como medir')
  expect(mocks.load).not.toHaveBeenCalled()
  await poll()
  expect(mocks.users).toHaveBeenCalledTimes(2)
  await act(async () => { host.querySelector('[aria-label="refresh"]').click() })
  expect(mocks.load).not.toHaveBeenCalled()

  await consult()
  expect(mocks.load).toHaveBeenCalledExactlyOnceWith({ cache: 'no-store' })
  expect(section().querySelector('time').dateTime).toEqual(new Date(report.generatedAt).toISOString())
  expect(value('Participações')).toBe('12')
  expect(value('Entradas por convite mantidas')).toBe('7')
  expect(value('Participações com check-in aprovado')).toBe('5')
  expect(value('Metas coletivas atingidas')).toBe('0 de 4')
  expect(value('Fotos rejeitadas atualmente')).toBe('0')
  expect(value('Respostas publicadas')).toBe('6')
  expect(value('Incentivos em publicações')).toBe('Amostra insuficiente')
  expect(value('Pessoas que silenciaram colegas')).toBe('0')
  expect(section().textContent).not.toContain('Retorno após abrir aviso')
  await poll()
  expect(mocks.load).toHaveBeenCalledTimes(1)

  mocks.load.mockResolvedValue({ ...report, participation: null, completion: null, rejectedPhotos: null })
  await consult()
  expect(mocks.load).toHaveBeenCalledTimes(2)
  expect(value('Participações')).toBeUndefined()
  expect(section().textContent).toContain('Amostra insuficiente')
  expect(value('Metas coletivas atingidas')).toBe('Amostra insuficiente')
  expect(value('Fotos rejeitadas atualmente')).toBe('Amostra insuficiente')
})

it('shows notice returns only when the server reports the metric, including a real zero or a suppressed sample', async () => {
  mocks.load.mockResolvedValueOnce({ ...report, returnAfterNotice: { eligible: 5, returned: 0 } })
  await render()
  await consult()
  expect(section().textContent).toContain('Retorno após abrir aviso')
  expect(section().textContent).toContain('janelas completas de sete dias')
  expect(section().textContent).toContain('check-in aprovado no mesmo desafio')
  expect(value('Janelas com retorno')).toBe('0 de 5')

  mocks.load.mockResolvedValueOnce({ ...report, returnAfterNotice: null })
  await consult()
  expect(value('Janelas com retorno')).toBe('Amostra insuficiente')
})

it('requires the BudBoost brand, enabled challenges and present ownership', async () => {
  mocks.brand = false
  await render()
  expect(section()).toBeUndefined()
  mocks.brand = true
  mocks.challenges = false
  await render()
  expect(section()).toBeUndefined()
  mocks.challenges = true
  await render()
  expect(section()).toBeTruthy()
  mocks.owner = false
  await poll()
  expect(section()).toBeUndefined()
  expect(mocks.load).not.toHaveBeenCalled()
})

it('clears results on forbidden, HTTP failure or invalid response and retries with the local action', async () => {
  await render()
  await consult()
  expect(value('Respostas publicadas')).toBe('6')
  mocks.load.mockRejectedValueOnce(Object.assign(new Error('internal details'), { status: 403 }))
  await consult()
  expect(section().querySelector('[role="alert"]').textContent).toContain('disponível para o proprietário')
  expect(section().querySelector('time')).toBeNull()
  expect(section().textContent).not.toContain('internal details')

  for (const response of [Object.assign(new Error('upstream failure'), { status: 503 }), { ...report, engagement: null }]) {
    if (response instanceof Error) mocks.load.mockRejectedValueOnce(response)
    else mocks.load.mockResolvedValueOnce(response)
    await consult()
    expect(section().querySelector('[role="alert"]').textContent).toContain('Não foi possível carregar os indicadores')
  }
  await consult()
  expect(section().querySelector('[role="alert"]')).toBeNull()
  expect(value('Respostas publicadas')).toBe('6')
})

it('keeps pending responses and completed results scoped to the owner and server', async () => {
  let release
  mocks.load.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  await render()
  await consult()
  expect(section().querySelector('button').disabled).toBe(true)
  expect(section().querySelector('[role="status"]').textContent).toContain('Consultando')

  mocks.server = 'https://second.test'
  await render()
  await act(async () => { release(report) })
  expect(section().querySelector('time')).toBeNull()
  expect(section().querySelector('button').textContent).toBe('Consultar indicadores')
  expect(mocks.load).toHaveBeenCalledTimes(1)

  await consult()
  expect(value('Participações')).toBe('12')
  mocks.user = { id: 'o2', name: 'Another owner', admin: true }
  await render()
  expect(value('Participações')).toBeUndefined()
  expect(mocks.load).toHaveBeenCalledTimes(2)
})
