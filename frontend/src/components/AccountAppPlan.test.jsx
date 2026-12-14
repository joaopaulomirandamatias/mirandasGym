// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useStore } from '../store/useStore.js'
import { api } from '../lib/api.js'
import { todayISO } from '../lib/format.js'
import AccountAppPlan from './AccountAppPlan.jsx'

vi.mock('../store/useStore.js', async () => {
  const { create } = await import('zustand')
  return { useStore: create(() => ({})) }
})
vi.mock('../lib/api.js', async importOriginal => ({ ...await importOriginal(), api: vi.fn() }))
vi.mock('../lib/i18n.js', async importOriginal => ({
  ...await importOriginal(), getLang: () => 'pt-BR', useLang: () => 'pt-BR', dateLocale: () => 'pt-BR',
}))

const day = 86400000
const now = Date.parse('2026-12-13T12:00:00Z')
const userId = 'user-test'
const free = { userId, tier: 'free', exerciseCatalog: 'basic', historyDays: 30, dailyExerciseLimit: 2, expiresAt: null }
const essential = { userId, tier: 'essential', exerciseCatalog: 'full', historyDays: null, dailyExerciseLimit: null, expiresAt: now + 2 * day }
const confirmed = appAccess => ({ signed_in: true, appAccessSync: true, ...(appAccess ? { appAccess } : {}) })
const initialSync = { server: 'https://one.test', status: 'ok', lastSynced: now - day }
const pending = { code: 'workout-daily-limit', workoutIds: ['pending-workout'], dates: [] }

let host, root, online
const render = (props = {}) => act(async () => { root.render(<AccountAppPlan {...props} />) })
const set = state => act(async () => { useStore.setState(state) })
const button = label => [...host.querySelectorAll('button')].find(element => element.textContent.trim() === label)
const click = label => act(async () => { button(label).click() })

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(now)
  online = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  const date = todayISO()
  api.mockReset().mockResolvedValue({ date, used: 1, limit: 2, remaining: 1, rev: 3 })
  useStore.setState({
    user: { id: userId }, ready: true, config: confirmed(free), storedAppAccess: null,
    sync: initialSync, S: { workouts: [] }, tourSandbox: false, refreshConfig: vi.fn(),
  }, true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('shows the catalogue, history and quota through entitlement changes in the same session without IA', async () => {
  const refreshConfig = vi.fn(async () => {
    const config = confirmed(essential)
    useStore.setState({ config })
    return config
  })
  await set({ refreshConfig })
  await render()

  expect(host.textContent).toContain('Meu plano')
  expect(host.textContent).toContain('Grátis')
  expect(host.textContent).toContain('Básico')
  expect(host.textContent).toContain('Últimos 30 dias')
  expect(host.textContent).toContain('2 por dia')
  expect(host.textContent).toContain('Sincronizado · 1 de 2 exercícios')
  expect(host.textContent).toContain('sem usar IA')
  expect(host.textContent).toContain('inclui todo o histórico salvo')
  expect(button('Gerenciar assinaturas')).toBeUndefined()
  expect(api).toHaveBeenCalledExactlyOnceWith('/api/workouts/daily-quota?date=' + todayISO())

  await click('Atualizar plano')
  expect(refreshConfig).toHaveBeenCalledOnce()
  expect(host.textContent).toContain('Plano atualizado.')
  expect(host.textContent).toContain('Acesso Essencial')
  expect(host.textContent.match(/Completo/g)).toHaveLength(2)
  expect(host.textContent).toContain('Sem limite')
  expect(host.querySelector('time').dateTime).toBe(new Date(essential.expiresAt).toISOString())
  expect(host.querySelector('aside')).toBeNull()

  await set({ config: confirmed(free) })
  expect(host.textContent).toContain('Grátis')
  expect(host.textContent).not.toContain('Acesso Essencial')
  expect(host.querySelector('time')).toBeNull()
  expect(api).toHaveBeenCalledTimes(2)
})

it('waits for signed in configuration and labels full access outside the pilot without naming a paid plan', async () => {
  await set({ config: null })
  await render()
  expect(host.textContent).toContain('Acesso ao app ainda não confirmado.')
  expect(host.textContent).not.toContain('Catálogo de exercícios')
  await set({ config: { signed_in: true } })
  expect(host.textContent).toContain('Acesso ao app ainda não confirmado.')

  await set({ config: confirmed() })
  expect(host.textContent).toContain('Acesso atual')
  expect(host.textContent.match(/Completo/g)).toHaveLength(2)
  expect(host.textContent).toContain('Sem limite')
  expect(host.textContent).not.toContain('Essencial')
  expect(api).not.toHaveBeenCalled()
})

it('identifies a cached grant offline and applies its expiration while the page stays open', async () => {
  online = false
  await set({ config: null, storedAppAccess: essential, sync: { ...initialSync, status: 'offline' } })
  await render()
  expect(host.textContent).toContain('Acesso Essencial')
  expect(host.textContent).toContain('Última situação disponível neste aparelho.')
  expect(host.textContent).not.toContain('12 de dezembro')
  expect(button('Atualizar plano').disabled).toBe(true)

  await act(async () => { await vi.advanceTimersByTimeAsync(2 * day) })
  expect(host.textContent).toContain('Grátis')
  expect(host.textContent).not.toContain('Acesso Essencial')
  expect(host.textContent).toContain('Última situação disponível neste aparelho.')
  expect(host.textContent).toContain('Neste aparelho · 0 de 2 exercícios')
  expect(host.querySelector('time')).toBeNull()
  expect(api).not.toHaveBeenCalled()
})

it('withholds profile data and actions during sync adoption, authentication, initial loading and tours', async () => {
  const onExport = vi.fn()
  const onReviewWorkouts = vi.fn()
  await set({ S: { workouts: [{ id: 'pending-workout', d: todayISO() }] }, ready: false })
  await render({ onExport, onReviewWorkouts })
  expect(host.textContent).toContain('Acesso ao app ainda não confirmado.')
  expect(host.querySelector('button')).toBeNull()

  for (const sync of [{ held: true, status: 'offline' }, { held: true, status: 'error' }, { auth: true, status: 'offline' }]) {
    await set({ sync: { ...initialSync, ...sync, workoutAccessIssue: pending }, ready: true })
    expect(host.textContent).toContain('Acesso indisponível no momento')
    expect(host.textContent).not.toContain('Catálogo de exercícios')
    expect(host.querySelector('button')).toBeNull()
  }
  await set({ sync: initialSync, config: { ...confirmed(free), signed_in: false }, storedAppAccess: free })
  expect(host.textContent).toContain('Entre novamente')
  expect(host.textContent).not.toContain('Grátis')
  expect(host.querySelector('button')).toBeNull()
  await set({ sync: initialSync, config: confirmed(free), tourSandbox: true })
  expect(host.textContent).toBe('')
  expect(api).not.toHaveBeenCalled()
})

it('discards refresh feedback from a server the account left and handles failures in the current scope', async () => {
  let complete
  const refreshConfig = vi.fn(() => new Promise(resolve => { complete = resolve }))
  await set({ refreshConfig })
  await render()
  await click('Atualizar plano')
  expect(button('Atualizando plano…').disabled).toBe(true)

  await set({ sync: { ...initialSync, server: 'https://two.test' }, config: null, storedAppAccess: null })
  await act(async () => { complete(confirmed(essential)) })
  expect(host.textContent).toContain('Acesso ao app ainda não confirmado.')
  expect(host.textContent).not.toContain('Plano atualizado.')
  expect(host.textContent).not.toContain('Essencial')
  expect(button('Atualizar plano').disabled).toBe(false)

  await set({ refreshConfig: vi.fn().mockResolvedValue(null) })
  await click('Atualizar plano')
  expect(host.querySelector('[role=alert]').textContent).toContain('Não foi possível atualizar o plano.')
  await set({ user: { id: 'different-user' }, config: confirmed(essential), storedAppAccess: essential })
  expect(host.querySelector('[role=alert]')).toBeNull()
  expect(host.textContent).not.toContain('Essencial')
})

it('offers optional actions and links only matching workouts still held on the device', async () => {
  const props = { onExport: vi.fn(), onReviewWorkouts: vi.fn(), onManageSubscriptions: vi.fn() }
  await set({ sync: { ...initialSync, workoutAccessIssue: pending } })
  await render(props)
  expect(button('Ver treinos a ajustar')).toBeUndefined()
  await click('Exportar dados')
  await click('Gerenciar assinaturas')
  expect(props.onExport).toHaveBeenCalledOnce()
  expect(props.onManageSubscriptions).toHaveBeenCalledOnce()

  await set({ S: { workouts: [{ id: 'pending-workout', d: todayISO() }] } })
  await click('Ver treinos a ajustar')
  expect(props.onReviewWorkouts).toHaveBeenCalledOnce()
  await set({ config: confirmed(essential) })
  expect(button('Ver treinos a ajustar')).toBeDefined()
  await set({ sync: initialSync })
  expect(button('Ver treinos a ajustar')).toBeUndefined()
})
