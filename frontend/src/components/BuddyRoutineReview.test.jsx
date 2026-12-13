// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStore } from '../store/useStore.js'
import BuddyRoutineReview from './BuddyRoutineReview.jsx'

const actions = vi.hoisted(() => ({ confirm: vi.fn(), toast: vi.fn() }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: actions.confirm }))
vi.mock('../store/useUI.js', () => ({ useUI: { getState: () => ({ toast: actions.toast }) } }))
vi.mock('../store/useStore.js', async () => {
  const { create } = await import('zustand')
  return { useStore: create(set => ({
    S: {}, user: null,
    update: change => set(state => {
      const S = structuredClone(state.S)
      change(S)
      return { S }
    }),
  })) }
})

const today = '2026-12-09'
const initial = () => ({
  weekStart: 1, week: { 1: ['A'] }, dayPlan: {},
  routines: [{ id: 'A', name: 'Costas', ex: [{ id: '0001' }] }],
  workouts: [
    { id: 'first', d: '2026-11-25', routineId: 'A' },
    { id: 'second', d: '2026-12-02', routineIds: ['A'] },
  ],
})

function Page() {
  const S = useStore(state => state.S)
  return <MemoryRouter><BuddyRoutineReview S={S} pt today={today} /></MemoryRouter>
}

describe('Buddy routine review', () => {
  let host, root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 9, 12))
    actions.confirm.mockClear()
    actions.toast.mockClear()
    useStore.setState({ S: initial(), user: { id: 'test-profile' } })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => root.render(<Page />))
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
  })

  const schedule = () => {
    const review = [...host.querySelectorAll('button')].find(button => button.textContent === 'Rever encaixe')
    act(() => review.click())
    return actions.confirm.mock.lastCall[0]
  }

  it('offers a date using the workout log and schedules only after confirmation', () => {
    expect(host.textContent).toContain('Seu histórico das quatro semanas anteriores mostra 2 registros dessa rotina nesse dia da semana.')
    const confirmation = schedule()
    expect(useStore.getState().S.dayPlan).toEqual({})
    act(() => confirmation.onConfirm())
    expect(useStore.getState().S.dayPlan).toEqual({ [today]: 'A' })
    expect(useStore.getState().S.week).toEqual({ 1: ['A'] })
    expect(actions.toast).toHaveBeenCalledWith('Treino adicionado à agenda.')
  })

  it('keeps a date that another device set to rest while the suggestion was open', () => {
    const confirmation = schedule()
    const newPlan = { [today]: 'rest' }
    act(() => useStore.setState({ S: { ...initial(), dayPlan: newPlan } }))
    act(() => confirmation.onConfirm())
    expect(useStore.getState().S.dayPlan).toEqual(newPlan)
    expect(actions.toast).toHaveBeenCalledWith('A agenda mudou. Confira as sugestões atualizadas.')
  })
})
