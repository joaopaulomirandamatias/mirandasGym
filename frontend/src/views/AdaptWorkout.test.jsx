// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AdaptWorkout from './AdaptWorkout.jsx'

const mocks = vi.hoisted(() => ({ S: null, start: vi.fn() }))
vi.mock('../store/useStore.js', () => {
  const useStore = select => select({ S: mocks.S })
  useStore.getState = () => ({ S: mocks.S })
  return { useStore }
})
vi.mock('../sheets.jsx', () => ({ startBuiltSession: mocks.start }))

let host, root
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  mocks.start.mockReset()
  mocks.S = {
    unit: 'kg', restSec: 90, workouts: [], exWeights: {}, dayPlan: {}, week: {}, equipProfiles: [],
    routines: [
      { id: 'r1', name: 'Rotina A', ex: [{ id: '0267', reps: 12, sets: 3 }] },
      { id: 'r2', name: 'Rotina B', ex: [{ id: '0025', reps: 8, sets: 3, weight: 60 }] }
    ]
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

const render = () => act(async () => { root.render(<MemoryRouter initialEntries={['/adapt-workout?routineId=r2']}><AdaptWorkout /></MemoryRouter>) })
const button = text => [...host.querySelectorAll('button')].find(item => item.textContent.trim() === text)
const click = text => act(async () => button(text).click())
const setup = host => ({ routine: host.querySelector('select'), equipment: host.querySelectorAll('select')[1] })

it('uses the requested routine and starts only the configuration that the user reviewed', async () => {
  await render()
  expect(setup(host).routine.value).toBe('r2')
  expect(button('Iniciar sessão adaptada')).toBeUndefined()
  const { equipment } = setup(host)
  await act(async () => {
    equipment.value = 'bodyweight'
    equipment.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await click('Gerar prévia')
  expect(mocks.start).not.toHaveBeenCalled()
  expect(host.textContent).toContain('Variação revisada para')
  await click('Iniciar sessão adaptada')
  expect(mocks.start).toHaveBeenCalledWith([expect.objectContaining({ id: '0662', weight: 0, sets: 3 })], 'Rotina B · sessão adaptada', undefined, { fixed: true })
  expect(mocks.S.routines[1].ex[0].weight).toBe(60)
})

it('requires a new review if a synced routine changed after preview', async () => {
  await render()
  await click('Gerar prévia')
  mocks.S = { ...mocks.S, routines: mocks.S.routines.map(routine => routine.id === 'r2'
    ? { ...routine, ex: [{ ...routine.ex[0], weight: 55 }] } : routine) }
  await click('Iniciar sessão adaptada')
  expect(mocks.start).not.toHaveBeenCalled()
  expect(host.querySelector('[role=status]').textContent).toContain('Revise a prévia atualizada')
  await click('Iniciar sessão adaptada')
  expect(mocks.start.mock.calls[0][0][0].weight).toBe(55)
})
