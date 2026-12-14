// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TrainerWeekSheet from './TrainerWeekSheet.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const { sendOps, toast } = vi.hoisted(() => ({ sendOps: vi.fn(), toast: vi.fn() }))
vi.mock('../store/useUI.js', () => ({ useUI: select => select({ toast }) }))
vi.mock('../lib/i18n.js', () => ({
  t: (text, ...args) => text.replace(/\{(\d+)\}/g, (_, index) => args[index]),
}))
vi.mock('../lib/trainer-api.js', () => ({
  sendOps,
  trainerError: error => error.message,
  weekdayName: day => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][day],
}))

const member = { id: 'student-id', name: 'Bruna' }
let host
let root
let close
let done

const plansOf = overrides => ({
  weekStart: 0,
  week: { 0: 0, 2: ['pull', 11], 3: 'run', 6: ['core'] },
  routines: [
    { id: 0, name: 'Legs' },
    { id: '0', name: 'Yoga' },
    { id: 'pull', name: 'Pull' },
    { id: 11, name: 'Shoulders' },
    { id: 'run', name: 'Run' },
    { id: 'core', name: 'Core' },
  ],
  ...overrides,
})

const mount = (level = 'apply', plans = plansOf()) => act(async () => {
  root.render(<TrainerWeekSheet member={member} plans={plans} level={level} close={close} done={done} />)
})
const button = label => [...host.querySelectorAll('button')]
  .find(el => (el.getAttribute('aria-label') || el.firstElementChild?.textContent) === label)
const select = label => [...host.querySelectorAll('select')]
  .find(el => (el.getAttribute('aria-label') || el.parentElement.firstElementChild.textContent) === label)
const option = (control, label) => [...control.options].find(el => el.textContent === label)
const click = label => act(async () => { button(label).click() })
const choose = (label, choice) => act(async () => {
  const control = select(label)
  control.value = option(control, choice).value
  control.dispatchEvent(new Event('change', { bubbles: true }))
})

beforeEach(() => {
  vi.resetAllMocks()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  close = vi.fn()
  done = vi.fn()
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
})

describe('TrainerWeekSheet', () => {
  it('previews and commits only changed recurring days, preserving destination order and numeric legacy IDs', async () => {
    const plans = plansOf({ queue: { ids: [0, 'pull'] }, dayPlan: { '2026-12-15': 'run' } })
    const snapshot = structuredClone(plans)
    sendOps.mockResolvedValue({ applied: 3, suggested: 0 })
    await mount('apply', plans)
    expect(button('Sunday').getAttribute('aria-pressed')).toBe('true')
    expect(button('Apply week changes').disabled).toBe(true)

    await choose('Move Legs from Sunday', 'Tuesday')
    await choose('Add a routine to Sunday', 'Yoga')
    await click('Wednesday')
    await click('Remove Run from Wednesday')
    const preview = host.querySelector('[role="status"]')
    expect(preview.textContent).toContain('Current schedule: Pull, Shoulders')
    expect(preview.textContent).toContain('Proposed schedule: Pull, Shoulders, Legs')
    expect(preview.textContent).toContain('Current schedule: Run')
    expect(preview.textContent).toContain('Proposed schedule: Rest')
    expect(sendOps).not.toHaveBeenCalled()

    await click('Apply week changes')
    expect(sendOps).toHaveBeenCalledExactlyOnceWith(member.id, [
      { op: 'week.set', day: 0, ids: ['0'], expectedIds: [0] },
      { op: 'week.set', day: 2, ids: ['pull', 11, 0], expectedIds: ['pull', 11] },
      { op: 'week.set', day: 3, ids: [], expectedIds: ['run'] },
    ])
    expect(plans).toEqual(snapshot)
    expect(toast).toHaveBeenCalledWith('Week plan updated.')
    expect(close).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('prevents moves into full days or onto a scheduled copy and keeps the source until a valid move', async () => {
    await mount('apply', plansOf({ week: { 0: 0, 1: [0], 2: ['pull', 11, 'core', 'run'] } }))
    const move = select('Move Legs from Sunday')
    expect(option(move, 'Monday (already scheduled)').disabled).toBe(true)
    expect(option(move, 'Tuesday (full)').disabled).toBe(true)
    await choose('Move Legs from Sunday', 'Tuesday (full)')
    expect(button('Remove Legs from Sunday')).toBeTruthy()
    expect(button('Apply week changes').disabled).toBe(true)
    await click('Tuesday')
    expect(select('Add a routine to Tuesday')).toBeUndefined()
    expect(host.textContent).toContain('This day already has four routines.')
    expect(sendOps).not.toHaveBeenCalled()
  })

  it('treats legacy empty strings as rest and ignores an empty routine selection', async () => {
    sendOps.mockResolvedValue({ applied: 1 })
    await mount('apply', plansOf({ week: { 0: '' } }))
    expect(button('Sunday').textContent).toContain('Rest')
    await choose('Add a routine to Sunday', 'Choose a routine')
    expect(button('Apply week changes').disabled).toBe(true)
    await choose('Add a routine to Sunday', 'Legs')
    await click('Apply week changes')
    expect(sendOps).toHaveBeenCalledExactlyOnceWith(member.id, [
      { op: 'week.set', day: 0, ids: [0], expectedIds: [] },
    ])
  })

  it('keeps a suggested edit batched and sends only once while the request is in flight', async () => {
    let reply
    sendOps.mockReturnValue(new Promise(resolve => { reply = resolve }))
    await mount('suggest')
    await choose('Add a routine to Sunday', 'Core')
    await act(async () => {
      const submit = button('Suggest week changes')
      submit.click()
      submit.click()
    })
    expect(sendOps).toHaveBeenCalledExactlyOnceWith(member.id, [
      { op: 'week.set', day: 0, ids: [0, 'core'], expectedIds: [0] },
    ])
    expect(button('Suggest week changes').disabled).toBe(true)
    expect(done).not.toHaveBeenCalled()
    await act(async () => { reply({ applied: 0, suggested: 1 }) })
    expect(toast).toHaveBeenCalledWith('Week changes sent. Bruna decides.')
    expect(done).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['week-changed', 409, 'The week plan changed. Reload it before trying again.'],
    ['level', 403, 'Your access to edit this week changed. Reload the student’s plan.'],
    ['not-shared', 403, 'Your access to edit this week changed. Reload the student’s plan.'],
  ])('closes the stale editor and requests a reload after %s', async (code, status, message) => {
    sendOps.mockRejectedValue(Object.assign(new Error('failed'), { status, data: { code } }))
    await mount()
    await click('Remove Legs from Sunday')
    await click('Apply week changes')
    expect(toast).toHaveBeenCalledWith(message)
    expect(close).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledTimes(1)
    await click('Apply week changes')
    expect(sendOps).toHaveBeenCalledTimes(1)
  })

  it('preserves the draft on a transient failure and retries only on an explicit click', async () => {
    sendOps.mockRejectedValueOnce(new Error('Connection unavailable')).mockResolvedValueOnce({ applied: 1 })
    await mount()
    await click('Remove Legs from Sunday')
    await click('Apply week changes')
    expect(host.querySelector('[role="alert"]').textContent).toBe('Connection unavailable')
    expect(close).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
    expect(sendOps).toHaveBeenCalledTimes(1)
    await click('Apply week changes')
    expect(sendOps.mock.calls[1]).toEqual(sendOps.mock.calls[0])
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('leaves the agenda closed to edits without change permission', async () => {
    await mount('view')
    expect(button('Apply week changes')).toBeUndefined()
    expect(button('Suggest week changes')).toBeUndefined()
    expect(select('Add a routine to Sunday')).toBeUndefined()
    await click('Close')
    expect(done).toHaveBeenCalledTimes(1)
    expect(sendOps).not.toHaveBeenCalled()
  })
})
