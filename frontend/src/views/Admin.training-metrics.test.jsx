// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Admin from './Admin.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ brand: true, user: null, owner: true, server: null, load: vi.fn(), users: 0 }))
vi.mock('../lib/brand.js', async original => ({
  ...await original(),
  get BUD_BRANDING() { return mocks.brand },
}))
vi.mock('../lib/api.js', () => ({
  api: (path, options) => {
    if (path === '/api/admin/training-metrics') return mocks.load(options)
    if (path === '/api/admin/users') {
      mocks.users += 1
      return Promise.resolve({ users: [{ ...mocks.user, owner: mocks.owner }] })
    }
    return Promise.resolve({ invites: [], rows: [] })
  },
  apiBlob: vi.fn(),
}))
vi.mock('../store/useStore.js', () => {
  const snap = () => ({ user: mocks.user, sync: { server: mocks.server }, S: {} })
  const useStore = selector => selector ? selector(snap()) : snap()
  useStore.getState = snap
  return { useStore }
})
vi.mock('../store/useUI.js', () => {
  const snap = () => ({ openSheet: () => {}, toast: () => {} })
  return { useUI: selector => selector(snap()) }
})
vi.mock('react-router-dom', () => ({ useNavigate: () => () => {}, useLocation: () => ({ state: null }) }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn() }))
vi.mock('./AdminCoach.jsx', () => ({ default: () => null }))
vi.mock('./AdminCommunity.jsx', () => ({ default: () => null }))
vi.mock('./AdminChallengeModeration.jsx', () => ({ default: () => null }))

const generatedAt = Date.parse('2026-12-14T01:30:00Z')
const weeklyActivity = [
  { from: '2026-12-07', to: '2026-12-13', activeAccounts: 4, activeDays: 11 },
  { from: '2026-11-30', to: '2026-12-06', activeAccounts: null, activeDays: null },
  { from: '2026-11-23', to: '2026-11-29', activeAccounts: null, activeDays: null },
  { from: '2026-11-16', to: '2026-11-22', activeAccounts: null, activeDays: null },
]
const report = { generatedAt, partial: true, activation: { eligible: 4, completed: 3 }, retention: null, weeklyActivity }
const registrationBounds = { from: Date.parse('2026-11-14T01:00:00Z'), through: Date.parse('2026-12-14T01:00:00Z') }

let host, root
const render = () => act(async () => { root.render(<Admin />) })
const section = () => [...host.querySelectorAll('section')].find(el => el.querySelector('h2')?.textContent === 'Como medir')
const registration = () => [...section().querySelectorAll('section')].find(el => el.querySelector('h3')?.textContent === 'Sucesso no cadastro')
const syncSection = () => [...section().querySelectorAll('section')].find(el => el.querySelector('h3')?.textContent === 'Tempo de sincronização')
const recoverySection = () => [...section().querySelectorAll('section')].find(el => el.querySelector('h3')?.textContent === 'Registros recuperados')
const reminderSection = () => [...section().querySelectorAll('section')].find(el => el.querySelector('h3')?.textContent === 'Lembretes duplicados')
const consult = () => act(async () => { section().querySelector('button').click() })

beforeEach(() => {
  vi.useFakeTimers()
  mocks.brand = true
  mocks.owner = true
  mocks.user = { id: 'owner-1', name: 'Owner', admin: true }
  mocks.server = 'https://first.test'
  mocks.users = 0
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

it('consults only on request and displays percentages, suppressed samples and truthful dates', async () => {
  await render()
  expect(section()).toBeTruthy()
  expect(mocks.load).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
  expect(mocks.users).toBeGreaterThan(1)
  await act(async () => { host.querySelector('[aria-label="refresh"]').click() })
  expect(mocks.load).not.toHaveBeenCalled()

  await consult()
  expect(mocks.load).toHaveBeenCalledExactlyOnceWith({ cache: 'no-store' })
  expect(section().textContent).toContain('75% · 3 de 4 contas')
  expect(registration()).toBeUndefined()
  expect(syncSection()).toBeUndefined()
  expect(recoverySection()).toBeUndefined()
  expect(reminderSection()).toBeUndefined()
  expect(section().textContent).toContain('Dados parciais')
  expect(section().textContent).toContain('90 dias')
  expect(section().textContent).toContain('28º e o 34º dia após o cadastro')
  expect(section().textContent).toContain('Quatro semanas completas em UTC')
  expect(section().querySelector('time').dateTime).toBe(new Date(generatedAt).toISOString())
  expect(section().querySelectorAll('tbody tr')).toHaveLength(4)
  expect(section().querySelector('tbody tr').textContent).toMatch(/4\s*11$/)
  expect(section().textContent.match(/Amostra insuficiente/g)).toHaveLength(4)
  expect(section().textContent).not.toContain('0%')
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(mocks.load).toHaveBeenCalledTimes(1)

  mocks.load.mockResolvedValue({ ...report, generatedAt: generatedAt + 60_000, partial: false,
    retention: { eligible: 5, returned: 0 } })
  await consult()
  expect(mocks.load).toHaveBeenCalledTimes(2)
  expect(section().textContent).toContain('0% · 0 de 5 contas')
  expect(section().textContent).not.toContain('Dados parciais')
  expect(section().querySelector('time').dateTime).toBe(new Date(generatedAt + 60_000).toISOString())
})

it('shows the explicitly closed UTC window and compares only known registration methods', async () => {
  mocks.load.mockResolvedValueOnce({ ...report, registration: {
    ...registrationBounds,
    total: { eligible: 18, completed: 12 },
    methods: { password: { eligible: 8, completed: 4 }, passkey: { eligible: 4, completed: 4 }, oidc: { eligible: 6, completed: 4 } },
  } })
  await render()
  await consult()
  const block = registration()
  expect(block.textContent).toContain('horas completas dos últimos 30 dias')
  expect(block.textContent).toContain('15 minutos')
  expect(block.textContent).toContain('Período em UTC')
  const dates = [...block.querySelectorAll('time')]
  expect(dates.map(node => node.dateTime)).toEqual(['2026-11-14T01:00:00.000Z', '2026-12-14T01:00:00.000Z'])
  expect(dates.map(node => node.textContent)).toEqual(['14/11/2026, 01:00', '14/12/2026, 01:00'])
  expect(block.textContent).toContain('66,7% · 12 de 18 tentativas concluídas')
  expect(block.textContent).toContain('Acessos que reencontram uma conta já vinculada ficam fora da contagem')
  expect([...block.querySelectorAll('tbody tr')].map(row => [...row.cells].map(cell => cell.textContent))).toEqual([
    ['Senha', '4 de 8', '50%'], ['Chave de acesso', '4 de 4', '100%'], ['Provedor de identidade', '4 de 6', '66,7%'],
  ])

  mocks.load.mockResolvedValueOnce({ ...report, registration: {
    ...registrationBounds, total: { eligible: 4, completed: 0 }, methods: { passkey: { eligible: 4, completed: 0 } },
  } })
  await consult()
  expect(registration().textContent).toContain('0% · 0 de 4 tentativas concluídas')
  expect([...registration().querySelectorAll('tbody th')].map(node => node.textContent)).toEqual(['Chave de acesso'])
})

it('keeps a redacted signup sample distinct from zero and preserves the other indicators with an unknown signup window', async () => {
  mocks.load.mockResolvedValueOnce({ ...report, registration: { ...registrationBounds, total: null, methods: null } })
    .mockResolvedValueOnce({ ...report, registration: { ...registrationBounds, through: generatedAt + 1000, total: null, methods: null } })
  await render()
  await consult()
  expect(registration().textContent).toContain('Amostra insuficiente')
  expect(registration().textContent).not.toContain('0%')
  expect(registration().querySelector('table')).toBeNull()
  expect(registration().querySelectorAll('time')).toHaveLength(2)

  await consult()
  expect(registration().textContent).toContain('Dados de cadastro indisponíveis')
  expect(registration().querySelector('time')).toBeNull()
  expect(section().textContent).toContain('75% · 3 de 4 contas')
})

it('shows bounded server and device times in each direction with separate, truthful outcomes', async () => {
  const sync = {
    ...registrationBounds,
    upload: {
      server: { samples: 12, p50UpperMs: 500, p95UpperMs: 120_000 },
      device: { samples: 9, p50UpperMs: 2000, p95UpperMs: null },
      outcomes: { completed: 12, conflicts: 3, rejected: 0, unavailable: 0, interrupted: 0 },
    },
    download: {
      server: { samples: 7, p50UpperMs: null, p95UpperMs: null },
      device: null,
      outcomes: null,
    },
  }
  mocks.load.mockResolvedValueOnce({ ...report, sync })
  await render()
  await consult()
  const block = syncSection()
  const [upload, download] = block.querySelectorAll('section')
  expect([...block.querySelectorAll('time')].map(node => node.dateTime)).toEqual(['2026-11-14T01:00:00.000Z', '2026-12-14T01:00:00.000Z'])
  expect(block.textContent).toContain('incluindo a rede')
  expect(block.textContent).toContain('checagens de revisão e o intervalo entre editar offline')
  expect(upload.querySelector('h4').textContent).toBe('Envio confirmado')
  expect(download.querySelector('h4').textContent).toBe('Recebimento de perfil')
  expect(download.textContent).toContain('perfil com dados')
  const cellText = direction => [...direction.querySelectorAll('tbody tr')].map(row => [...row.cells].map(cell => cell.textContent))
  expect(cellText(upload)).toEqual([
    ['Servidor', '12', 'Até 500 ms', 'Até 120 s'],
    ['Dispositivo', '9', 'Até 2 s', 'Acima de 120 s'],
  ])
  expect(cellText(download)).toEqual([
    ['Servidor', '7', 'Acima de 120 s', 'Acima de 120 s'], ['Dispositivo', 'Amostra insuficiente'],
  ])
  expect([...upload.querySelectorAll('dt')].map(label => [label.textContent, label.nextElementSibling.textContent])).toEqual([
    ['Concluídas', '12'], ['Conflitos de revisão', '3'], ['Rejeitadas', '0'], ['Indisponíveis', '0'], ['Interrompidas', '0'],
  ])
  expect(download.querySelector('dl')).toBeNull()
  expect(download.textContent).toContain('Desfechos indisponíveis nesta amostra.')
})

it('suppresses invalid synchronization data without replacing the registration and training results', async () => {
  const empty = { server: null, device: null, outcomes: null }
  const sync = { ...registrationBounds, upload: empty, download: {
    ...empty, device: { samples: 4, p50UpperMs: null, p95UpperMs: 1000 },
  } }
  mocks.load.mockResolvedValueOnce({ ...report, sync, registration: { ...registrationBounds, total: null, methods: null } })
  await render()
  await consult()
  expect(syncSection().textContent).toContain('Dados de sincronização indisponíveis.')
  expect(syncSection().querySelector('table')).toBeNull()
  expect(registration().textContent).toContain('Amostra insuficiente')
  expect(section().textContent).toContain('75% · 3 de 4 contas')

  mocks.load.mockResolvedValueOnce({ ...report, sync: { ...registrationBounds, upload: empty, download: empty } })
  await consult()
  expect([...syncSection().querySelectorAll('tbody td')].map(cell => cell.textContent)).toEqual(Array(4).fill('Amostra insuficiente'))
  expect(syncSection().querySelectorAll('dl')).toHaveLength(0)
})

it('shows saved recoveries by origin in the UTC window and distinguishes zero from a suppressed sample', async () => {
  mocks.load.mockResolvedValueOnce({ ...report, recovery: {
    ...registrationBounds,
    offline: { operations: 4, added: 12, updated: 0 },
    backup: null,
    serverCopy: { operations: 3, added: 0, updated: 6 },
  } })
  await render()
  await consult()
  const block = recoverySection()
  expect(block.textContent).toContain('30 dias fechados')
  expect(block.textContent).toContain('gravados no servidor após uma recuperação identificada pelo app')
  expect(block.textContent).toContain('espelho de emergência do app nativo')
  expect(block.textContent).toContain('o mesmo treino pode aparecer em mais de uma operação')
  expect([...block.querySelectorAll('time')].map(node => node.dateTime)).toEqual(['2026-11-14T01:00:00.000Z', '2026-12-14T01:00:00.000Z'])
  expect(block.querySelector('table').getAttribute('aria-label')).toBe('Registros recuperados por origem')
  expect([...block.querySelectorAll('tbody tr')].map(row => [...row.cells].map(cell => cell.textContent))).toEqual([
    ['Após voltar a conexão', '4', '12', '0'], ['Cópia de segurança', 'Amostra insuficiente'],
    ['Cópia anterior do servidor', '3', '0', '6'],
  ])
})

it('handles all suppressed origins and keeps other indicators when the recovery payload is invalid', async () => {
  const unavailable = { ...registrationBounds, offline: null, backup: null, serverCopy: null }
  mocks.load.mockResolvedValueOnce({ ...report, recovery: unavailable })
    .mockResolvedValueOnce({ ...report, recovery: { ...unavailable, backup: { operations: 6, added: 0, updated: 1 } } })
  await render()
  await consult()
  expect([...recoverySection().querySelectorAll('tbody td')].map(cell => cell.textContent)).toEqual(Array(3).fill('Amostra insuficiente'))
  expect(recoverySection().textContent).not.toContain('Dados de recuperação indisponíveis')

  await consult()
  expect(recoverySection().textContent).toContain('Dados de recuperação indisponíveis.')
  expect(recoverySection().querySelector('table')).toBeNull()
  expect(section().textContent).toContain('75% · 3 de 4 contas')
  expect(section().querySelector('[role=alert]')).toBeNull()
})

it('shows observed browser pushes, extra destinations and prevented sends without inventing a delivery rate', async () => {
  mocks.load.mockResolvedValueOnce({ ...report, reminderReliability: {
    window: { from: registrationBounds.from, to: registrationBounds.through },
    counts: { unique: 9, duplicates: 0, prevented: 4 },
  } })
  await render()
  await consult()
  const block = reminderSection()
  expect(block.textContent).toContain('aceite pelo serviço de push do navegador')
  expect(block.textContent).toContain('A exibição no aparelho fica fora da apuração')
  expect(block.textContent).toContain('Destinos aceitos além do primeiro na mesma ocorrência')
  expect(block.textContent).toContain('quando o envio ao navegador preferido foi aceito')
  expect([...block.querySelectorAll('time')].map(node => node.dateTime)).toEqual(['2026-11-14T01:00:00.000Z', '2026-12-14T01:00:00.000Z'])
  expect([...block.querySelectorAll('dt')].map(label => [label.querySelector('strong').textContent, label.nextElementSibling.textContent])).toEqual([
    ['Ocorrências enviadas', '9'], ['Envios extras', '0'], ['Envios evitados', '4'],
  ])
  expect(block.textContent).not.toContain('%')
})

it('shows same-browser sends as part of the extras and validates the optional count', async () => {
  const window = { from: registrationBounds.from, to: registrationBounds.through }
  const totals = { unique: 9, duplicates: 3, prevented: 4 }
  mocks.load.mockResolvedValueOnce({ ...report, reminderReliability: { window, counts: { ...totals, sameBrowser: 2 } } })
    .mockResolvedValueOnce({ ...report, reminderReliability: { window, counts: { ...totals, sameBrowser: 0 } } })
    .mockResolvedValueOnce({ ...report, reminderReliability: { window, counts: { ...totals, sameBrowser: 4 } } })
    .mockResolvedValueOnce({ ...report, reminderReliability: { window, counts: { ...totals, sameBrowser: null } } })
  await render()
  await consult()
  const rows = () => [...reminderSection().querySelectorAll('dt')].map(label => [label.querySelector('strong').textContent, label.nextElementSibling.textContent])
  expect(rows()).toEqual([
    ['Ocorrências enviadas', '9'], ['Envios extras', '3'], ['Envios no mesmo navegador', '2'], ['Envios evitados', '4'],
  ])
  expect(reminderSection().textContent).toContain('opção de receber em todos os dispositivos')
  expect(reminderSection().textContent).toContain('mesmo navegador identificado na mesma ocorrência')

  await consult()
  expect(rows()[2]).toEqual(['Envios no mesmo navegador', '0'])

  await consult()
  expect(reminderSection().querySelector('dl')).toBeNull()
  expect(section().textContent).toContain('75% · 3 de 4 contas')

  await consult()
  expect(reminderSection().textContent).toContain('Dados de lembretes indisponíveis')
  expect(reminderSection().querySelector('dl')).toBeNull()
})

it('distinguishes a small reminder sample from invalid data and keeps the rest of the report', async () => {
  const window = { from: registrationBounds.from, to: registrationBounds.through }
  mocks.load.mockResolvedValueOnce({ ...report, reminderReliability: { window, counts: null } })
    .mockResolvedValueOnce({ ...report, reminderReliability: { window, counts: { unique: 9, duplicates: -1, prevented: 4 } } })
    .mockResolvedValueOnce({ ...report, reminderReliability: { window, counts: { unique: 2, duplicates: 0, prevented: 0 } } })
    .mockResolvedValueOnce({ ...report, reminderReliability: { window: { ...window, to: generatedAt + 1 }, counts: null } })
  await render()
  await consult()
  expect(reminderSection().textContent).toContain('Amostra insuficiente')
  expect(reminderSection().querySelector('dl')).toBeNull()
  expect(reminderSection().querySelectorAll('time')).toHaveLength(2)

  await consult()
  expect(reminderSection().textContent).toContain('Dados de lembretes indisponíveis')
  expect(reminderSection().querySelector('dl')).toBeNull()
  expect(section().textContent).toContain('75% · 3 de 4 contas')

  await consult()
  expect(reminderSection().querySelector('dl')).toBeNull()

  await consult()
  expect(reminderSection().querySelector('time')).toBeNull()
  expect(section().querySelector('[role=alert]')).toBeNull()
})

it('hides the card without BudBoost branding or when the admin loses ownership', async () => {
  mocks.brand = false
  await render()
  expect(section()).toBeUndefined()
  expect(mocks.load).not.toHaveBeenCalled()
  mocks.brand = true
  await render()
  await consult()
  expect(section().querySelector('time')).toBeTruthy()
  mocks.owner = false
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
  expect(section()).toBeUndefined()
  expect(mocks.load).toHaveBeenCalledTimes(1)
})

it('hides the previous answer after denied access or failed loading and allows another consultation', async () => {
  await render()
  await consult()
  expect(section().querySelector('time')).toBeTruthy()

  mocks.load.mockRejectedValueOnce(Object.assign(new Error('private payload'), { status: 403 }))
  await consult()
  expect(section().querySelector('[role="alert"]').textContent).toContain('disponível para o proprietário')
  expect(section().querySelector('time')).toBeNull()
  expect(section().textContent).not.toContain('private payload')

  mocks.load.mockRejectedValueOnce(new Error('network timeout'))
  await consult()
  expect(section().querySelector('[role="alert"]').textContent).toContain('Não foi possível carregar as métricas')
  await consult()
  expect(section().querySelector('[role="alert"]')).toBeNull()
  expect(section().querySelector('time')).toBeTruthy()
})

it('discards an old answer when the server changes and resets the card for another owner', async () => {
  let resolveOld
  mocks.load.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve }))
  await render()
  await consult()
  expect(section().querySelector('button').disabled).toBe(true)
  expect(section().querySelector('[role="status"]').textContent).toContain('Consultando')

  mocks.server = 'https://second.test'
  await render()
  expect(section().querySelector('button').textContent).toBe('Consultar métricas')
  await act(async () => { resolveOld(report) })
  expect(section().querySelector('time')).toBeNull()
  expect(mocks.load).toHaveBeenCalledTimes(1)

  mocks.load.mockResolvedValueOnce({ ...report, activation: { eligible: 4, completed: 4 } })
  await consult()
  expect(section().textContent).toContain('100% · 4 de 4 contas')
  mocks.user = { id: 'owner-2', name: 'New owner', admin: true }
  await render()
  expect(section().querySelector('time')).toBeNull()
  expect(section().querySelector('button').textContent).toBe('Consultar métricas')
  expect(mocks.load).toHaveBeenCalledTimes(2)
})
