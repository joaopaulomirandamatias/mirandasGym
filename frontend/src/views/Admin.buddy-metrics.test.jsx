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
const DAY_MS = 86_400_000
const from = generatedAt - 30 * DAY_MS
const report = { generatedAt, from, partial: true, usage: { conversationsStarted: 0, repliesCompleted: 0 }, usefulness: null }
const progressThrough = Date.parse('2026-12-14T00:00:00Z')
const progressEngagement = {
  from: progressThrough - 30 * DAY_MS, through: progressThrough,
  weeklyReaders: 7, monthlyReaders: null, nextWorkoutStarters: 3,
}
const cohortThrough = progressThrough - 7 * DAY_MS
const followThrough = { from: cohortThrough - 30 * DAY_MS, through: cohortThrough, eligible: 12, returned: 7 }
const progressDelivery = {
  from: progressThrough - 30 * DAY_MS, through: progressThrough,
  channels: {
    push: { optOutAccounts: 0, attempted: 10, accepted: 8, delivered: null, duplicateAccepts: null, costPerDelivery: null },
    email: { optOutAccounts: null, attempted: 15, accepted: 13, delivered: 11, duplicateAccepts: 3,
      costPerDelivery: { currency: 'USD', averageMicros: 1250 } },
    whatsapp: { optOutAccounts: 3, attempted: 12, accepted: 10, delivered: 9, duplicateAccepts: 0,
      costPerDelivery: { currency: 'BRL', averageMicros: 0 } },
  },
}

let host, root
const render = () => act(async () => { root.render(<Admin />) })
const section = () => [...host.querySelectorAll('section')].find(el => el.querySelector('h2')?.textContent === 'Indicadores do Buddy')
const followThroughSection = () => [...section().querySelectorAll('h3')]
  .find(heading => heading.textContent === 'Treinos após abrir o resumo')?.closest('section')
const deliverySection = () => [...section().querySelectorAll('h3')]
  .find(heading => heading.textContent === 'Avisos de resumo por canal')?.closest('section')
const channelValues = channel => [...channel.querySelectorAll('dd')].map(node => node.textContent.replace(/\u00a0/g, ' '))
const consult = () => act(async () => { section().querySelector('button').click() })
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
const withFollowThrough = value => ({ ...report, progressEngagement: { ...progressEngagement, followThrough: value } })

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
  expect(section().textContent).not.toContain('Conciliação de créditos')
  expect(section().textContent).not.toContain('Uso dos resumos de treino')
  expect(followThroughSection()).toBeUndefined()
  expect(deliverySection()).toBeUndefined()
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

it('distinguishes readers from workout starts and shows only eligible aggregates over complete UTC days', async () => {
  mocks.load.mockResolvedValueOnce({ ...report, progressEngagement: {
    ...progressEngagement,
    userId: 'private-fixture',
    workoutDate: '2026-12-05',
  } })
  await render()
  await consult()
  const engagement = section().querySelector('section')
  expect(engagement.querySelector('h3').id).toBe(engagement.getAttribute('aria-labelledby'))
  expect(engagement.textContent).toContain('30 dias completos em UTC')
  expect([...engagement.querySelectorAll('time')].map(node => node.dateTime)).toEqual(['2026-11-14', '2026-12-13'])
  expect([...engagement.querySelectorAll('dt')].map(node => node.textContent)).toEqual([
    'Aberturas do resumo semanal', 'Aberturas do resumo mensal', 'Inícios pelo atalho',
  ])
  expect([...engagement.querySelectorAll('dd')].map(node => node.textContent)).toEqual(['7', 'Indisponível', '3'])
  expect(engagement.innerHTML).not.toMatch(/private-fixture|2026-12-05/)
  expect(followThroughSection()).toBeUndefined()
})

it('keeps existing Buddy indicators when the progress window is unavailable', async () => {
  mocks.load.mockResolvedValueOnce({ ...report, progressEngagement: null })
  await render()
  await consult()
  expect(section().querySelector('section').textContent).toContain('Dados indisponíveis.')
  expect(section().textContent).toContain('Conversas iniciadas')
  expect(section().querySelector('[role=alert]')).toBeNull()
})

it('shows the opening dates of the fully observed cohort and describes the training records', async () => {
  mocks.load.mockResolvedValueOnce(withFollowThrough(followThrough))
  await render()
  await consult()

  const cohort = followThroughSection()
  expect(cohort.querySelector('h3').id).toBe(cohort.getAttribute('aria-labelledby'))
  expect([...cohort.querySelectorAll('time')].map(node => node.dateTime)).toEqual(['2026-11-07', '2026-12-06'])
  expect(cohort.textContent).toContain('Primeira abertura por conta')
  expect(cohort.textContent).toContain('em UTC')
  expect(cohort.textContent).toContain('7 de 12 contas têm no histórico pelo menos um treino dos sete dias seguintes à abertura.')
})

it.each([0, 3])('shows %i when the other outcome is empty and the cohort meets the minimum', async returned => {
  mocks.load.mockResolvedValueOnce(withFollowThrough({ ...followThrough, eligible: 3, returned }))
  await render()
  await consult()

  expect(followThroughSection().querySelector('strong').textContent).toBe(`${returned} de 3 contas`)
})

it.each([
  ['null counts', { ...followThrough, eligible: null, returned: null }],
  ['null report', null],
  ['a cohort below the minimum', { ...followThrough, eligible: 2, returned: 0 }],
  ['too few accounts with a workout', { ...followThrough, returned: 2 }],
  ['too few accounts without a workout', { ...followThrough, returned: 11 }],
  ['a return total larger than the cohort', { ...followThrough, returned: 13 }],
  ['an invalid count type', { ...followThrough, returned: '7' }],
  ['an invalid timestamp', { ...followThrough, from: '2026-11-07' }],
  ['an opening window shorter than 30 days', { ...followThrough, from: followThrough.from + DAY_MS }],
  ['a cohort still within the seven-day observation period', { ...followThrough,
    from: followThrough.from + DAY_MS, through: followThrough.through + DAY_MS }],
])('withholds both counts for %s without hiding the other Buddy metrics', async (_, value) => {
  mocks.load.mockResolvedValueOnce(withFollowThrough(value))
  await render()
  await consult()

  const cohort = followThroughSection()
  expect(cohort.textContent).toContain('Amostra insuficiente ou dados indisponíveis.')
  expect(cohort.querySelector('strong, time')).toBeNull()
  expect(section().textContent).toContain('Aberturas do resumo semanal')
  expect(section().querySelector('[role=alert]')).toBeNull()
})

it('shows delivery evidence by channel with an accessible heading, UTC dates and explicit zero values', async () => {
  mocks.load.mockResolvedValueOnce({ ...report, progressDelivery })
  await render()
  await consult()

  const delivery = deliverySection()
  expect(delivery.querySelector('h3').id).toBe(delivery.getAttribute('aria-labelledby'))
  expect(delivery.textContent).toContain('30 dias completos em UTC')
  expect([...delivery.querySelectorAll('time')].map(node => node.dateTime)).toEqual(['2026-11-14', '2026-12-13'])
  const channels = [...delivery.querySelectorAll('section')]
  expect(channels.map(channel => channel.querySelector('h4').textContent)).toEqual(['Push no navegador', 'E-mail', 'WhatsApp'])
  const labels = ['Contas que desativaram', 'Avisos com tentativa', 'Avisos aceitos pelo serviço', 'Entregas confirmadas',
    'Aceites extras por duplicidade', 'Custo médio por entrega']
  for (const channel of channels) {
    expect(channel.querySelector('h4').id).toBe(channel.getAttribute('aria-labelledby'))
    expect([...channel.querySelectorAll('dt')].map(node => node.textContent)).toEqual(labels)
  }
  expect(channelValues(channels[0])).toEqual(['0', '10', '8', 'Indisponível', 'Indisponível', 'Indisponível'])
  expect(channelValues(channels[1])).toEqual(['Indisponível', '15', '13', '11', '3', 'US$ 0,00125'])
  expect(channelValues(channels[2])).toEqual(['3', '12', '10', '9', '0', 'R$ 0,00'])
})

it('withholds unsupported push outcomes, invalid fields and costs without confirmed deliveries', async () => {
  const channels = {
    push: { ...progressDelivery.channels.push, delivered: 9, duplicateAccepts: 7,
      costPerDelivery: { currency: 'USD', averageMicros: 55 } },
    email: { ...progressDelivery.channels.email, attempted: '15', duplicateAccepts: -3,
      costPerDelivery: { currency: 'EUR', averageMicros: 1250 } },
    whatsapp: { ...progressDelivery.channels.whatsapp, delivered: 0 },
    unknown: { providerId: 'private-provider-fixture' },
  }
  mocks.load.mockResolvedValueOnce({ ...report, progressDelivery: { ...progressDelivery, channels } })
  await render()
  await consult()

  const delivery = deliverySection()
  const cards = [...delivery.querySelectorAll('section')]
  expect(cards).toHaveLength(3)
  expect(delivery.innerHTML).not.toContain('private-provider-fixture')
  expect(channelValues(cards[0]).slice(3)).toEqual(['Indisponível', 'Indisponível', 'Indisponível'])
  expect(channelValues(cards[1])).toEqual(['Indisponível', 'Indisponível', '13', '11', 'Indisponível', 'Indisponível'])
  expect(channelValues(cards[2]).slice(3)).toEqual(['0', '0', 'Indisponível'])
})

it.each([null, { ...progressDelivery, through: progressDelivery.through + 1 }])('keeps other indicators if the delivery window is unavailable', async value => {
  mocks.load.mockResolvedValueOnce({ ...report, progressDelivery: value })
  await render()
  await consult()

  expect(deliverySection().textContent).toContain('Amostra insuficiente ou dados indisponíveis.')
  expect(deliverySection().querySelector('time, dl')).toBeNull()
  expect(section().textContent).toContain('Conversas iniciadas')
  expect(section().querySelector('[role=alert]')).toBeNull()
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

it('shows aggregate reconciliation and only labeled wallet categories with accessible row and column headers', async () => {
  const walletCounts = { attempts: 5, matched: 3, pending: 0, discrepancies: null, unverifiable: 1 }
  const privateId = 'fixture-wallet-opaque-493857'
  const creditReconciliation = { attempts: 16, matched: 9, pending: 0, discrepancies: null, unverifiable: 3,
    requestId: 'fixture-private-request', credits: 789456123,
    wallets: [
      { wallet: 'manual', ...walletCounts, userId: 'fixture-private-user' },
      { wallet: 'group', ...walletCounts }, { wallet: 'friends', ...walletCounts },
      { wallet: privateId, ...walletCounts },
    ] }
  mocks.load.mockResolvedValueOnce({ ...report, creditReconciliation })
  await render()
  await consult()
  const details = section()
  expect(details.textContent).toContain('Conciliação de créditos')
  expect(details.textContent).toContain('pedidos aceitos e monitorados de chat e análise')
  const summary = label => [...details.querySelectorAll('dt')].find(node => node.textContent === label)?.nextElementSibling.textContent
  expect(summary('Pedidos')).toBe('16')
  expect(summary('Conciliados')).toBe('9')
  expect(summary('Pendentes')).toBe('0')
  expect(summary('Divergências')).toBe('Indisponível')
  expect(summary('Sem comprovação')).toBe('3')

  const table = details.querySelector('table')
  const scrollArea = table.closest('[role=region]')
  expect(scrollArea.tabIndex).toBe(0)
  expect(scrollArea.style.overflow).toBe('auto')
  expect([...table.querySelectorAll('thead [scope=col]')].map(node => node.textContent)).toEqual([
    'Carteira', 'Pedidos', 'Conciliados', 'Pendentes', 'Divergências', 'Sem comprovação',
  ])
  expect([...table.querySelectorAll('tbody [scope=row]')].map(node => node.textContent)).toEqual([
    'Créditos manuais', 'Assinatura de grupo', 'Grupo de amigos',
  ])
  expect([...table.querySelectorAll('tbody tr:first-child td')].map(node => node.textContent)).toEqual(['5', '3', '0', 'Indisponível', '1'])
  expect(details.innerHTML).not.toMatch(/fixture-wallet-opaque|fixture-private|789456123/)
  expect([...details.querySelectorAll('button')].map(node => node.textContent)).toEqual(['Consultar novamente'])
})

it('distinguishes unavailable reconciliation, an empty window and suppressed wallet details', async () => {
  const zero = { attempts: 0, matched: 0, pending: 0, discrepancies: 0, unverifiable: 0, wallets: [] }
  mocks.load.mockResolvedValueOnce({ ...report, creditReconciliation: null })
    .mockResolvedValueOnce({ ...report, creditReconciliation: zero })
    .mockResolvedValueOnce({ ...report, creditReconciliation: { ...zero, attempts: 4, matched: null } })
  await render()
  await consult()
  expect(section().textContent).toContain('Conciliação de créditos')
  expect(section().textContent).not.toContain('Nenhum pedido para conciliar')
  expect(section().querySelector('table')).toBeNull()

  await consult()
  expect(section().textContent).toContain('Nenhum pedido para conciliar nesta janela.')
  expect(section().querySelector('table')).toBeNull()

  await consult()
  expect(section().textContent).toContain('Detalhamento por carteira indisponível nesta janela.')
  expect(section().querySelector('table')).toBeNull()
  const matched = [...section().querySelectorAll('dt')].find(node => node.textContent === 'Conciliados')
  expect(matched.nextElementSibling.textContent).toBe('Indisponível')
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
