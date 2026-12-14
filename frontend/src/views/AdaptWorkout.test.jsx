// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ACC_V } from '../lib/equipment.js'
import { t } from '../lib/i18n.js'
import { useStore } from '../store/useStore.js'
import AdaptWorkout from './AdaptWorkout.jsx'

const mocks = vi.hoisted(() => ({ start: vi.fn() }))
vi.mock('../store/useStore.js', async () => {
  const { create } = await import('zustand')
  return { useStore: create(() => ({})) }
})
vi.mock('../sheets.jsx', () => ({ startBuiltSession: mocks.start }))

let host, root
const sync = { server: 'https://first.test', status: 'ok' }
const lift = (id, other = {}) => ({ id, mode: 'reps', reps: 8, sets: 3, weight: 60, ...other })
const gym = { id: 'gym', name: 'Minha academia', accV: ACC_V, equipment: ['barbell', 'dumbbell', 'bench'] }
const userId = 'test-profile'
const free = { userId, tier: 'free', exerciseCatalog: 'basic' }
const essential = { userId, tier: 'essential', exerciseCatalog: 'full', expiresAt: Date.now() + 60 * 60_000 }

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  mocks.start.mockReset()
  const S = {
    unit: 'kg', restSec: 90, workouts: [], exWeights: {}, dayPlan: {}, week: {}, equipProfiles: [],
    routines: [
      { id: 'r1', name: 'Rotina A', ex: [{ id: '0267', reps: 12, sets: 3 }] },
      { id: 'r2', name: 'Rotina B', ex: [{ id: '0025', reps: 8, sets: 3, weight: 60 }] }
    ]
  }
  useStore.setState({ S, sync, user: { id: userId }, ready: true, config: null, tourSandbox: false }, true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

const render = () => act(async () => { root.render(<MemoryRouter initialEntries={['/adapt-workout?routineId=r2']}><AdaptWorkout /></MemoryRouter>) })
const button = text => [...host.querySelectorAll('button')].find(item => item.textContent.trim() === text)
const click = text => act(async () => button(text).click())
const setup = host => ({ routine: host.querySelector('select'), equipment: host.querySelectorAll('select')[1] })
const set = state => act(async () => { useStore.setState(state) })
const change = (input, value) => act(async () => {
  if (input.tagName === 'SELECT') {
    input.value = value
    input.dispatchEvent(new Event('change', { bubbles: true }))
  } else {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
})
const selectFor = index => host.querySelector(`select[id$="-choice-${index}"]`)
const prepareGymRoutine = async ex => {
  const S = useStore.getState().S
  await set({ S: { ...S, equipProfiles: [gym], routines: [S.routines[0], { ...S.routines[1], ex }] } })
  await render()
  await change(setup(host).equipment, 'profile:gym')
}

it('uses the requested routine and starts only the configuration that the user reviewed', async () => {
  await render()
  expect(setup(host).routine.value).toBe('r2')
  expect(button('Iniciar sessão adaptada')).toBeUndefined()
  await change(setup(host).equipment, 'bodyweight')
  await click('Gerar prévia')
  expect(mocks.start).not.toHaveBeenCalled()
  expect(host.textContent).toContain('Variação revisada para')
  await click('Iniciar sessão adaptada')
  expect(mocks.start).toHaveBeenCalledWith([expect.objectContaining({ id: '0662', weight: 0, sets: 3 })],
    'Rotina B · sessão adaptada', undefined, { fixed: true, validate: expect.any(Function) })
  expect(mocks.start.mock.calls[0][3].validate()).toBe(true)
  expect(useStore.getState().S.routines[1].ex[0].weight).toBe(60)
})

it('allows a treadmill routine only after selecting the treadmill for today', async () => {
  const S = useStore.getState().S
  const cardio = [{ id: '2197', mode: 'cardio', min: 12, sets: 1 }]
  await set({ S: { ...S, routines: [S.routines[0], { ...S.routines[1], ex: cardio }] } })
  await render()
  await change(setup(host).equipment, 'custom')
  const equipment = name => [...host.querySelectorAll('fieldset input[type=checkbox]')]
    .find(input => input.labels[0].textContent.trim() === t(name))

  await act(async () => equipment('stationary bike').click())
  await click('Gerar prévia')
  expect(button('Iniciar sessão adaptada')).toBeUndefined()

  await act(async () => equipment('treadmill').click())
  await click('Gerar prévia')
  await click('Iniciar sessão adaptada')
  expect(mocks.start.mock.calls[0][0]).toEqual([expect.objectContaining({ id: '2197', mode: 'cardio' })])
})

it('requires a new review if a synced routine changed after preview', async () => {
  await render()
  await click('Gerar prévia')
  const S = useStore.getState().S
  await set({ S: { ...S, routines: S.routines.map(routine => routine.id === 'r2'
    ? { ...routine, ex: [{ ...routine.ex[0], weight: 55 }] } : routine) } })
  await click('Confirmar prévia atualizada')
  expect(mocks.start).not.toHaveBeenCalled()
  expect(host.querySelector('[role=status]').textContent).toContain('Revise a prévia atualizada')
  await click('Iniciar sessão adaptada')
  expect(mocks.start.mock.calls[0][0][0].weight).toBe(55)
})

it('recalculates the sets, rest and estimate for a selected backup without moving focus or editing the routine', async () => {
  const main = lift('0025', { subs: ['0289'], subCfg: { '0289': lift('0289', { sets: 2, restSec: 40, weight: 18 }) } })
  await prepareGymRoutine([main])
  await click('Gerar prévia')
  expect(host.textContent).toContain('7 min estimados')
  const choice = selectFor(0)
  expect(choice.labels[0].textContent).toContain('Opções para')
  expect(choice.value).toBe('0025')
  choice.focus()

  await change(choice, '0289')
  expect(selectFor(0)).toBe(choice)
  expect(document.activeElement).toBe(choice)
  expect(host.querySelector('[role=status]').textContent).toBe('Prévia recalculada.')
  expect(host.textContent).toContain('4 min estimados')
  expect(host.textContent).toContain('40 s de pausa')
  expect(host.textContent).toContain('2 ×')
  await click('Iniciar sessão adaptada')
  expect(mocks.start.mock.calls[0][0]).toEqual([expect.objectContaining({ id: '0289', sets: 2, restSec: 40, weight: 18 })])
  expect(useStore.getState().S.routines[1].ex).toEqual([main])
})

it('keeps the alternatives available and focused when the selected variant no longer fits', async () => {
  const original = lift('0025', { sets: 1 })
  const next = lift('0313', { sets: 1, subs: ['0289'], subCfg: { '0289': lift('0289', { sets: 1, reps: 30 }) } })
  await prepareGymRoutine([original, next])
  await change(host.querySelector('input[type=number]'), '5')
  await click('Gerar prévia')
  expect(host.textContent).not.toContain('Ficou de fora para caber no tempo.')
  const choice = selectFor(1)
  choice.focus()
  await change(choice, '0289')

  expect(host.textContent).toContain('1 exercício ficou de fora da sessão.')
  expect(host.querySelector('[role=status]').textContent).toContain('Confira os exercícios que ficaram de fora.')
  expect(choice.closest('li').textContent).toContain('Ficou de fora para caber no tempo.')
  expect(selectFor(1)).toBe(choice)
  expect(document.activeElement).toBe(choice)
  await change(choice, '0313')
  expect(host.textContent).not.toContain('Ficou de fora para caber no tempo.')
})

it('revalidates account access again after weigh-in and requires another review if a choice is no longer available', async () => {
  await set({ config: { appAccess: essential } })
  await prepareGymRoutine([lift('0025', { subs: ['0289'] })])
  await click('Gerar prévia')
  await change(selectFor(0), '0289')
  await click('Iniciar sessão adaptada')
  const initial = mocks.start.mock.calls[0][3].validate
  expect(mocks.start.mock.calls[0][0][0].id).toBe('0289')

  await set({ config: { appAccess: free } })
  expect([...selectFor(0)?.options ?? []].some(option => option.value === '0289')).toBe(false)
  await act(async () => { expect(initial()).toBe(false) })
  expect(host.querySelector('[role=status]').textContent).toContain('Revise a prévia atualizada')
  await click('Iniciar sessão adaptada')
  expect(mocks.start.mock.calls[1][0][0].id).toBe('0025')
})

it('clears a provisional choice after a form field change and invalidates the previous start after a server switch', async () => {
  await prepareGymRoutine([lift('0025', { subs: ['0289'] })])
  await click('Gerar prévia')
  await change(selectFor(0), '0289')
  await change(setup(host).equipment, 'routine')
  expect(button('Iniciar sessão adaptada')).toBeUndefined()
  await change(setup(host).equipment, 'profile:gym')
  await click('Gerar prévia')
  expect(selectFor(0).value).toBe('0025')
  await click('Iniciar sessão adaptada')
  const validate = mocks.start.mock.calls[0][3].validate

  await set({ sync: { ...sync, server: 'https://second.test' } })
  expect(host.textContent).not.toContain('Prévia da sessão')
  expect(validate()).toBe(false)
})
