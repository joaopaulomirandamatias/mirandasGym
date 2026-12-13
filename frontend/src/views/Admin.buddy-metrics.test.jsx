// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Admin from './Admin.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ api: vi.fn(), load: vi.fn(), brand: true, owner: true, server: '' }))
vi.mock('../lib/brand.js', async original => ({ ...await original(), get BUD_BRANDING() { return mocks.brand } }))
vi.mock('../lib/api.js', () => ({ api: mocks.api, apiBlob: vi.fn() }))
vi.mock('../store/useStore.js', () => {
  const getState = () => ({ user: { id: 'owner', name: 'Owner', admin: true }, sync: { server: mocks.server },
    config: { buddy: { enabled: false } }, S: {} })
  return { useStore: Object.assign(selector => selector ? selector(getState()) : getState(), { getState }) }
})
vi.mock('../store/useUI.js', () => ({ useUI: selector => selector({ openSheet: () => {}, toast: () => {} }) }))
vi.mock('react-router-dom', () => ({ useNavigate: () => () => {}, useLocation: () => ({ state: null }) }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn() }))
vi.mock('./AdminCoach.jsx', () => ({ default: () => null }))
vi.mock('./AdminCommunity.jsx', () => ({ default: () => null }))
vi.mock('./AdminChallengeModeration.jsx', () => ({ default: () => null }))

const generatedAt = Date.parse('2026-12-14T01:30:00Z')
const from = generatedAt - 30 * 86_400_000
const report = { generatedAt, from, partial: true, usage: { conversationsStarted: 0, repliesCompleted: 0 }, usefulness: null }

let host, root
const render = () => act(async () => { root.render(<Admin />) })
const section = () => [...host.querySelectorAll('section')].find(el => el.querySelector('h2')?.textContent === 'Indicadores do Buddy')
const consult = () => act(async () => { section().querySelector('button').click() })
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(15_000) })

beforeEach(() => {
  vi.useFakeTimers()
  mocks.brand = true
  mocks.owner = true
  mocks.server = 'https://budboost.test'
  mocks.load.mockReset().mockResolvedValue(report)
  mocks.api.mockReset().mockImplementation(async (path, options) => {
    if (path === '/api/admin/buddy-metrics') return mocks.load(options)
    if (path === '/api/admin/users') return { users: [{ id: 'owner', name: 'Owner', admin: true, owner: mocks.owner }] }
    return { invites: [], rows: [] }
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

it('queries only on demand with chat inactive and distinguishes zero from unavailable aggregates', async () => {
  await render()
  expect(section()).toBeTruthy()
  await poll()
  await act(async () => { host.querySelector('[aria-label="refresh"]').click() })
  expect(mocks.api.mock.calls.filter(([path]) => path === '/api/admin/users')).toHaveLength(3)
  expect(mocks.load).not.toHaveBeenCalled()

  await consult()
  expect(mocks.load).toHaveBeenCalledExactlyOnceWith({ cache: 'no-store' })
  expect(section().textContent).not.toContain('Custo estimado')
  expect([...section().querySelectorAll('time')].map(node => node.dateTime)).toEqual([generatedAt, from].map(at => new Date(at).toISOString()))
  expect(section().textContent).toContain('Dados parciais')
  expect(section().textContent).toContain('30 minutos de intervalo')
  expect(section().textContent).toContain('chat e análises de progresso')
  expect([...section().querySelectorAll('dd')].map(node => node.textContent)).toEqual(['0', '0'])
  expect(section().textContent).toContain('Amostra insuficiente ou dados indisponíveis')
  await poll()
  expect(mocks.load).toHaveBeenCalledTimes(1)

  mocks.load.mockResolvedValueOnce({ ...report, partial: false, usage: null, usefulness: { rated: 4, useful: 3 } })
  await consult()
  expect(section().textContent).toContain('75% · 3 positivas em 4 avaliações')
  expect(section().textContent).not.toContain('Dados parciais')
  expect(section().querySelector('dl')).toBeNull()

  mocks.load.mockResolvedValueOnce({ ...report, usefulness: { rated: 0, useful: 0 } })
  await consult()
  expect(section().textContent).toContain('0 respostas avaliadas')
})

it('shows provider coverage and historical prices even with new pricing disabled', async () => {
  const cost = {
    attempts: 9, measuredAttempts: 6, pricedAttempts: 3, estimatedUsdMicros: 7480,
    tokens: { input: 80, output: 6, cachedInput: null, cacheWrite: 0 },
    conversations: { closed: 4, priced: 3, averageUsdMicros: 2493 },
  }
  const value = label => [...section().querySelectorAll('dt')].find(node => node.textContent === label)?.nextElementSibling.textContent
  mocks.load.mockResolvedValueOnce({ ...report, pricingConfigured: false, cost })
  await render()
  await consult()
  expect(section().textContent).toContain('Novas chamadas ficam sem estimativa enquanto não houver tarifa configurada.')
  expect(section().textContent).toContain('30 minutos sem novo envio')
  expect(value('Chamadas ao provedor')).toBe('9')
  expect(value('Com consumo registrado')).toBe('6')
  expect(value('Com custo registrado')).toBe('3')
  expect(value('Estimativa em dólares')).toMatch(/US\$\s+0,00748/)
  expect(value('Entrada lida do cache')).toBe('Indisponível')
  expect(value('Gravados no cache')).toBe('0')
  expect(value('Conversas encerradas')).toBe('4')
  expect(value('Custo médio estimado')).toMatch(/US\$\s+0,002493/)

  mocks.load.mockResolvedValueOnce({ ...report, pricingConfigured: true, cost: { ...cost, pricedAttempts: 6, estimatedUsdMicros: 0,
    measuredAttempts: null, tokens: null, conversations: { closed: 4, priced: null, averageUsdMicros: null } } })
  await consult()
  expect(section().textContent).not.toContain('Novas chamadas ficam sem estimativa')
  expect(value('Estimativa em dólares')).toMatch(/US\$\s+0,00$/)
  expect(value('Com consumo registrado')).toBe('Indisponível')
  expect(value('Custo médio estimado')).toBe('Indisponível')

  mocks.load.mockResolvedValueOnce({ ...report, pricingConfigured: true, cost: null })
  await consult()
  expect(section().textContent).toContain('Custo estimado')
  expect(value('Chamadas ao provedor')).toBeUndefined()
  expect(section().textContent).toContain('Amostra insuficiente ou dados indisponíveis.')
})

it('requires BudBoost and ownership and clears the previous answer when an owner query is rejected', async () => {
  mocks.brand = false
  await render()
  expect(section()).toBeUndefined()
  mocks.brand = true
  mocks.owner = false
  await poll()
  expect(section()).toBeUndefined()
  expect(mocks.load).not.toHaveBeenCalled()

  mocks.owner = true
  await poll()
  await consult()
  mocks.load.mockRejectedValueOnce(Object.assign(new Error('dados internos'), { status: 403 }))
  await consult()
  expect(section().querySelector('[role=alert]').textContent).toContain('disponível para o proprietário')
  expect(section().querySelector('time')).toBeNull()
  expect(section().textContent).not.toContain('dados internos')
  await consult()
  expect(section().querySelector('[role=alert]')).toBeNull()
})

it('drops the response from the previous server if an owner changes context during a query', async () => {
  let finish
  mocks.load.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await render()
  await consult()
  expect(section().querySelector('button').disabled).toBe(true)
  expect(section().querySelector('[role=status]').textContent).toContain('Consultando')
  mocks.server = 'https://second.test'
  await render()
  await act(async () => { finish(report) })
  expect(section().querySelector('time')).toBeNull()
  expect(section().querySelector('button').textContent).toBe('Consultar indicadores do Buddy')
  expect(mocks.load).toHaveBeenCalledTimes(1)
})
