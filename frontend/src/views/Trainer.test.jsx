// @vitest-environment happy-dom
// The trainer dashboard: the list with its flags and week dots, the detail with only what was
// shared, assigning to several at once, the gym lead's view, and nobody else getting in.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
let TrainerPage   // imported fresh per test: the page keeps the last list for 15 s, and the gym lead's is empty

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ answers: {}, calls: [], posts: [], sheets: [], closedSheets: [], confirmations: [], toasts: [], navs: [], params: {}, search: '', config: null, uid: 'u_marco', routines: [], nativeActive: null, removeNative: vi.fn() }))
vi.mock('../lib/api.js', () => ({
  api: (path, opts) => {
    const key = path.split('?')[0]
    mocks.calls.push(path)
    if (opts?.method === 'POST') {
      mocks.posts.push([key, JSON.parse(opts.body)])
      const response = mocks.answers['POST ' + key]
      return typeof response === 'function' ? response() : Promise.resolve(response || { ok: true })
    }
    return key in mocks.answers ? Promise.resolve(typeof mocks.answers[key] === 'function' ? mocks.answers[key](path) : mocks.answers[key]) : Promise.reject(Object.assign(new Error('nope'), { data: { code: 'not-found' } }))
  }
}))
vi.mock('../store/useStore.js', () => {
  const snap = () => ({ user: { id: mocks.uid, name: 'Marco' }, config: mocks.config, S: { lang: 'en', routines: mocks.routines } })
  const useStore = selector => selector ? selector(snap()) : snap()
  useStore.getState = snap
  return { useStore }
})
vi.mock('../store/useUI.js', () => {
  const snap = () => ({ toast: m => mocks.toasts.push(m), openSheet: render => {
    mocks.sheets.push(render)
    return { close: () => mocks.closedSheets.push(render) }
  } })
  const useUI = selector => selector ? selector(snap()) : snap()
  useUI.getState = snap
  return { useUI }
})
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ search: mocks.search, pathname: '/trainer' }), useNavigate: () => to => mocks.navs.push(to),
  useParams: () => mocks.params, Navigate: ({ to }) => { mocks.navs.push('redirect:' + to); return null },
}))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn(options => {
  const sheet = { options, close: vi.fn() }
  mocks.confirmations.push(sheet)
  return sheet
}) }))
vi.mock('../lib/mobile.js', async importOriginal => ({
  ...await importOriginal(),
  onAppActive: callback => {
    mocks.nativeActive = callback
    return Promise.resolve({ remove: mocks.removeNative })
  },
}))

const mounted = []
function render(el) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => root.render(el))
  return host
}
const settle = () => act(() => new Promise(r => setTimeout(r, 0)))
const click = el => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
const byText = (host, text) => [...host.querySelectorAll('button')].find(b => b.textContent.trim() === text)
const today = new Date().toISOString().slice(0, 10)
const lv = (o = {}) => ({ metrics: 'view', workouts: 'view', plans: 'apply', bodyweight: 'off', measurements: 'off', photos: 'off', notes: 'off', nutrition: 'off', ...o })

beforeEach(async () => {
  vi.resetModules()
  TrainerPage = (await import('./Trainer.jsx')).default
  document.body.innerHTML = ''
  for (const k of ['calls', 'posts', 'sheets', 'closedSheets', 'confirmations', 'toasts', 'navs']) mocks[k].length = 0
  mocks.nativeActive = null
  mocks.removeNative.mockClear()
  mocks.params = {}; mocks.search = ''
  mocks.uid = 'u_marco'
  mocks.routines = [{ id: 'm1', name: 'Strong 5x5', ex: [{ id: '0025' }] }]
  mocks.config = { trainers: { on: true, roles: { trainer: true, lead: false } } }
  mocks.answers = {
    '/api/trainer/members': { today, leads: [], requests: 0, members: [
      { grantId: 'g1', member: { id: 'u_lea', name: 'Lea Sommer' }, gym: null, levels: lv(), paused: null, since: 1, exNames: [],
        summary: { shares: ['metrics'], lastWorkout: today, streak: 11, week: { done: 2, planned: 4 }, flags: [{ kind: 'pr', n: 2 }] } },
      { grantId: 'g2', member: { id: 'u_tim', name: 'Tim Roth' }, gym: null, levels: lv({ plans: 'suggest' }), paused: null, since: 1, exNames: [],
        summary: { shares: ['metrics'], lastWorkout: '2026-10-01', streak: 0, week: { done: 0, planned: 2 }, flags: [{ kind: 'inactive', days: 30 }] } },
      { grantId: 'g3', member: { id: 'u_jo', name: 'Jo Keller' }, gym: null, levels: lv({ plans: 'off' }), paused: 'left-gym', since: 1, exNames: [], summary: { flags: [] } },
    ] },
    '/api/trainer': { gyms: [], canInviteFree: true, codes: [], requests: [{ id: 'gr9', member: { id: 'u_mia', name: 'Mia' }, scopes: { metrics: 'view' } }], members: [] },
    '/api/trainer/member': { member: { id: 'u_lea', name: 'Lea Sommer' }, today, levels: lv(), grants: [{ id: 'g1', kind: 'trainer', gym: null }],
      shared: ['metrics', 'workouts', 'plans'], unit: 'kg', customEx: [],
      metrics: { lastWorkout: today, streak: 11, week: { done: 2, planned: 4 }, perWeek: 2.5, flags: [], stats: { weeks: [{ week: today, sessions: 2 }] } },
      workouts: { list: [{ id: 'w1', d: today, name: 'Push A', entries: [], prs: [], volume: 900, sets: 6, mins: 45 }], next: null },
      plans: { routines: [{ id: 'tr_1', name: 'Strong 5x5', ex: [{ id: '0025' }], _by: { kind: 'trainer', name: 'Marco' }, origin: { kind: 'trainer' } }], week: { 1: ['tr_1'] }, dayPlan: {}, weekStart: 1 },
      comments: [{ id: 'c1', workoutId: 'w1', text: 'Lovely bench', at: 1, seen: true }], suggestions: [], changes: [] },
  }
})
afterEach(() => { for (const r of mounted.splice(0)) act(() => r.unmount()) })

describe('the trainer list', () => {
  it('lists people, who needs a nudge first, paused last, with flags and this week as dots', async () => {
    const host = render(<TrainerPage />)
    await settle()
    const names = [...host.querySelectorAll('.tr-row-t')].map(n => n.textContent)
    expect(names).toEqual(['Tim Roth', 'Lea Sommer', 'Jo Keller'])
    expect(host.textContent).toContain('Quiet for 30 days')
    expect(host.textContent).toContain('2 new PRs')
    expect(host.querySelector('.tr-dots').getAttribute('aria-label')).toBe('0 of 2 this week')
    expect(host.textContent).toContain('Paused for now')
    // The connection request waits on top.
    expect(host.textContent).toContain('Mia')
    await click(byText(host, 'Confirm'))
    expect(mocks.posts).toContainEqual(['/api/trainer/requests/answer', { id: 'gr9', accept: true }])
  })
  it('searches and filters', async () => {
    const host = render(<TrainerPage />)
    await settle()
    await click(byText(host, 'PRs'))
    expect([...host.querySelectorAll('.tr-row-t')].map(n => n.textContent)).toEqual(['Lea Sommer'])
  })
  it('filters low frequency without treating unavailable stats or paused links as a low result', async () => {
    const [lea, tim, jo] = mocks.answers['/api/trainer/members'].members
    const low = { status: 'low', recentDays: 1, previousDays: 3 }
    lea.summary.weeklyReview = low
    tim.summary.weeklyReview = low
    tim.levels.metrics = 'off'
    jo.summary.weeklyReview = low
    const host = render(<TrainerPage />)
    await settle()
    expect([...host.querySelectorAll('.tr-row .tr-pill.warn')].filter(node => node.textContent === 'Low frequency')).toHaveLength(1)
    expect(host.textContent).toContain('Unknown frequency')
    await click(byText(host, 'Low frequency'))
    expect([...host.querySelectorAll('.tr-row-t')].map(n => n.textContent)).toEqual(['Lea Sommer'])
  })
  it('shows seat use and refreshes after a concurrent acceptance fills the plan', async () => {
    const overview = mocks.answers['/api/trainer']
    overview.seats = { limit: 5, used: 3, held: 1, occupied: 4, available: 1, expiresAt: Date.now() + 86400000, status: 'active' }
    mocks.answers['POST /api/trainer/requests/answer'] = () => {
      mocks.answers['/api/trainer'] = { ...overview, seats: { ...overview.seats, used: 4, occupied: 5, available: 0 } }
      return Promise.reject(Object.assign(new Error('seat unavailable'), { data: { code: 'trainer-seats-full' } }))
    }
    const host = render(<TrainerPage />)
    await settle()
    expect(host.textContent).toContain('Occupied seats3 in use · 1 held until renewal4 of 5')
    expect(host.textContent).toContain('Plan expires on')
    await act(async () => { byText(host, 'Confirm').click() })
    expect(mocks.toasts).toContain('The personal training plan has no available seats.')
    expect(host.textContent).toContain('5 of 5')
    expect(byText(host, 'Confirm')).toBeTruthy()
  })
  it('does not show another trainer’s cached seat plan', async () => {
    mocks.answers['/api/trainer'].seats = { limit: 2, used: 2, held: 0, occupied: 2, available: 0, expiresAt: Date.now() - 86400000, status: 'expired' }
    const first = render(<TrainerPage />)
    await settle()
    expect(first.textContent).toContain('Plan expired on')
    mocks.uid = 'u_ruth'
    mocks.answers['/api/trainer'] = { gyms: [], canInviteFree: true, seats: null, requests: [], members: [] }
    const second = render(<TrainerPage />)
    expect(second.textContent).not.toContain('Personal training seats')
    await settle()
    expect(second.textContent).not.toContain('Personal training seats')
  })
  it('opens a member, and assigns to several at once', async () => {
    const host = render(<TrainerPage />)
    await settle()
    await click(host.querySelectorAll('.tr-row-b')[1])
    expect(mocks.navs).toContain('/trainer/m/u_lea')
    await click(byText(host, 'Select'))
    for (const b of host.querySelectorAll('.tr-row .chk')) await click(b)
    expect(host.querySelector('.tr-bulk').textContent).toContain('3 selected')
    await click(byText(host, 'Assign a routine'))
    expect(mocks.sheets.length).toBe(1)
    // The sheet says per person how it will land, before anything is sent.
    const sheet = render(mocks.sheets[0](() => {}))
    expect(sheet.textContent).toContain('Added directly')
    expect(sheet.textContent).toContain('As a suggestion')
    expect(sheet.textContent).toContain('Skipped, plans not shared')
    await click(byText(sheet, 'Send to 2'))
    expect(mocks.posts.find(p => p[0] === '/api/trainer/assign')[1]).toMatchObject({ routineId: 'm1' })
    expect(mocks.posts.find(p => p[0] === '/api/trainer/assign')[1].memberIds.sort()).toEqual(['u_jo', 'u_lea', 'u_tim'])
  })
  it('nobody else: no roles, no dashboard', async () => {
    mocks.config = { trainers: { on: true, roles: { trainer: false, lead: false } } }
    render(<TrainerPage />)
    expect(mocks.navs).toContain('redirect:/home')
    expect(mocks.calls.length).toBe(0)
  })
})

describe('trainer workout templates', () => {
  const model = {
    id: 'tm_fixture', revision: 2, name: 'Foundation', folder: 'Strength',
    routine: { name: 'Foundation', ex: [{ id: 'c_fixture', sets: 3, reps: 8 }] },
    customEx: [{ id: 'c_fixture', n: 'Landmine press' }],
  }

  it('saves one of the trainer’s routines and opens its preserved preview from a folder', async () => {
    mocks.answers['/api/trainer/templates'] = { templates: [] }
    mocks.answers['POST /api/trainer/templates'] = () => {
      mocks.answers['/api/trainer/templates'] = { templates: [model] }
      return { template: model }
    }
    const page = render(<TrainerPage />)
    await settle()
    await click(byText(page, 'Workout templates'))
    const sheet = render(mocks.sheets[0](() => {}))
    await settle()
    await click(byText(sheet, 'New template'))
    await act(async () => { byText(sheet, 'Save template').click() })
    expect(mocks.posts).toContainEqual(['/api/trainer/templates', { routineId: 'm1', name: 'Strong 5x5', folder: '' }])
    expect(sheet.textContent).toContain('Strength')
    await click([...sheet.querySelectorAll('button')].find(b => b.textContent.includes('Foundation')))
    expect(sheet.textContent).toContain('Template preview')
    expect(sheet.textContent).toContain('Landmine press')
  })

  it('reviews and sends a saved template without a source routine using the displayed revision', async () => {
    mocks.routines = []
    mocks.answers['/api/trainer/templates'] = { templates: [model] }
    const page = render(<TrainerPage />)
    await settle()
    await click(byText(page, 'Select'))
    await click(page.querySelector('.tr-row .chk'))
    await click(byText(page, 'Assign a routine'))
    const sheet = render(mocks.sheets[0](() => {}))
    await settle()
    expect(sheet.textContent).toContain('Template · Strength / Foundation')
    expect(sheet.textContent).toContain('Template preview')
    expect(sheet.textContent).toContain('Landmine press')
    expect(sheet.textContent).toContain('As a suggestion')
    await act(async () => { byText(sheet, 'Send to 1').click() })
    expect(mocks.posts).toContainEqual(['/api/trainer/assign', { templateId: model.id, templateRevision: model.revision, memberIds: ['u_tim'], day: null }])
  })

  it('does not fall back to another routine if a reviewed template disappears', async () => {
    mocks.routines = []
    mocks.answers['/api/trainer/templates'] = { templates: [model] }
    const { AssignSheet } = await import('../components/TrainerSheets.jsx')
    const sheet = render(<AssignSheet members={[{ member: { id: 'u_tim', name: 'Tim' }, levels: lv() }]} close={() => {}} />)
    await settle()
    mocks.answers['POST /api/trainer/assign'] = () => {
      mocks.answers['/api/trainer/templates'] = { templates: [] }
      return Promise.reject(Object.assign(new Error('missing'), { data: { code: 'no-template' } }))
    }
    mocks.routines = [{ id: 'r_other', name: 'Other routine', ex: [{ id: '0025' }] }]
    await act(async () => { byText(sheet, 'Send to 1').click() })
    expect(sheet.querySelector('[role="alert"]')?.textContent).toBe('This template is unavailable.')
    expect(byText(sheet, 'Send to 1')?.disabled).toBe(true)
    expect(mocks.posts.filter(p => p[0] === '/api/trainer/assign')).toHaveLength(1)
  })
})

describe('trainer classes', () => {
  const group = { id: 'cl_strength', revision: 2, name: 'Strength', memberCount: 2 }
  const lea = { grantId: 'g1', member: { id: 'u_lea', name: 'Lea Sommer' }, levels: { plans: 'apply', metrics: 'view' }, gym: null,
    review: { status: 'low', recentDays: 1, previousDays: 3 } }
  const tim = { grantId: 'g2', member: { id: 'u_tim', name: 'Tim Roth' }, levels: { plans: 'off', metrics: 'off' }, gym: 'FitBox' }
  const jo = { grantId: 'g3', member: { id: 'u_jo', name: 'Jo Keller' }, gym: null }
  const library = async () => {
    mocks.answers['/api/trainer/classes'] = { classes: [group] }
    mocks.answers['/api/trainer/class'] = { class: group, members: [lea, tim], eligible: [lea, tim, jo] }
    const page = render(<TrainerPage />)
    await settle()
    await click(byText(page, 'Classes'))
    const sheet = render(mocks.sheets[0](() => {}))
    await settle()
    return sheet
  }
  const field = (host, value) => act(() => {
    const input = host.querySelector('#trainer-class-name')
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setValue.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const openGroup = async sheet => {
    await act(async () => { [...sheet.querySelectorAll('button')].find(b => b.textContent.includes('Strength')).click() })
  }

  it('creates a class, edits its roster and confirms deletion', async () => {
    const sheet = await library()
    mocks.answers['POST /api/trainer/classes'] = { class: group }
    await click(byText(sheet, 'New class'))
    await field(sheet, 'Strength')
    await act(async () => { byText(sheet, 'Save class').click() })
    expect(mocks.posts).toContainEqual(['/api/trainer/classes', { name: 'Strength' }])
    expect(sheet.textContent).toContain('Unknown frequency')
    expect(sheet.textContent).toContain('Low frequency')

    await click(byText(sheet, 'Edit class'))
    await field(sheet, 'Strength group')
    await click(sheet.querySelector('[aria-label="Select Tim Roth"]'))
    await click(sheet.querySelector('[aria-label="Select Jo Keller"]'))
    mocks.answers['POST /api/trainer/classes/update'] = () => {
      mocks.answers['/api/trainer/class'] = { class: { ...group, name: 'Strength group', revision: 3 }, members: [lea, jo], eligible: [lea, tim, jo] }
      return mocks.answers['/api/trainer/class']
    }
    await act(async () => { byText(sheet, 'Save class').click() })
    expect(mocks.posts).toContainEqual(['/api/trainer/classes/update', { id: group.id, revision: 2, name: 'Strength group', grantIds: ['g1', 'g3'] }])
    expect(sheet.textContent).toContain('Strength group')
    expect(sheet.textContent).not.toContain('Tim Roth')

    const { confirmSheet } = await import('../sheets.jsx')
    await click(byText(sheet, 'Delete class'))
    mocks.answers['/api/trainer/classes'] = { classes: [] }
    await act(async () => { await confirmSheet.mock.calls.at(-1)[0].onConfirm() })
    expect(mocks.posts).toContainEqual(['/api/trainer/classes/delete', { id: group.id, revision: 3 }])
    expect(sheet.textContent).toContain('You have no classes yet.')
  })

  it('assigns a saved template to selected authorized students and shows the server result for each', async () => {
    const sheet = await library()
    await openGroup(sheet)
    const timRow = [...sheet.querySelectorAll('.lrow')].find(e => e.textContent.includes('Tim Roth'))
    expect(timRow.querySelector('[role="checkbox"]')).toBeNull()
    expect(timRow.textContent).toContain('Unknown frequency')
    mocks.answers['/api/trainer/templates'] = { templates: [{ id: 'tm_class', revision: 7, name: 'Full body', folder: '', routine: { ex: [{ id: '0025' }] } }] }
    await click(sheet.querySelector('[aria-label="Select Lea Sommer"]'))
    await click(byText(sheet, 'Assign template'))
    const assignment = render(mocks.sheets[1](() => {}))
    await settle()
    expect(assignment.textContent).toContain('Template · Full body')
    expect(assignment.textContent).not.toContain('Strong 5x5')
    mocks.answers['POST /api/trainer/assign'] = { applied: 0, suggested: 0, skipped: 1, results: [{ memberId: 'u_lea', name: 'Lea Sommer', reason: 'week-full', outcome: 'skipped' }] }
    await act(async () => { byText(assignment, 'Send to 1').click() })
    expect(mocks.posts).toContainEqual(['/api/trainer/assign', { classId: group.id, templateId: 'tm_class', templateRevision: 7, memberIds: ['u_lea'], day: null }])
    expect(assignment.textContent).toContain('Assignment results')
    expect(assignment.textContent).toContain('Lea Sommer')
    expect(assignment.textContent).toContain('Day already has four routines')
  })
})

describe('one member', () => {
  it.each(['withdrawn', 'accepted'])('updates the activity when an open suggestion becomes %s', async status => {
    const endpoint = '/api/trainer/suggestion/withdraw'
    const projection = mocks.answers['/api/trainer/member']
    const summary = [{ kind: 'week.set', day: 1, name: 'Strong 5x5' }]
    projection.suggestions = [
      { id: 's1', at: 3, status: 'open', canWithdraw: true, summary },
      { id: 's2', at: 2, status: 'open', summary },
      { id: 's3', at: 1, status: 'declined', summary },
    ]
    mocks.params = { id: 'u_lea' }
    let respond
    mocks.answers['POST ' + endpoint] = () => new Promise((resolve, reject) => {
      respond = () => status === 'withdrawn'
        ? resolve({ status })
        : reject(Object.assign(new Error('Already answered'), { status: 410, data: { code: 'not-open', status } }))
    })
    const host = render(<TrainerPage />)
    await settle()
    click(byText(host, 'You'))
    const buttons = [...host.querySelectorAll('button')].filter(b => b.textContent === 'Withdraw suggestion')
    expect(buttons).toHaveLength(1)
    act(() => { buttons[0].click(); buttons[0].click() })
    expect(mocks.posts).toEqual([[endpoint, { memberId: 'u_lea', id: 's1' }]])
    expect(buttons[0].disabled).toBe(true)
    projection.suggestions[0] = { ...projection.suggestions[0], status, canWithdraw: false }
    await act(async () => { respond() })
    expect(host.querySelector('.tr-activity-meta').textContent).toContain(status === 'withdrawn' ? 'Withdrawn' : 'Taken')
    expect(byText(host, 'Withdraw suggestion')).toBeUndefined()
    expect(mocks.toasts.includes('Suggestion withdrawn.')).toBe(status === 'withdrawn')
  })
  const weeklyPeriods = {
    recentPeriod: { from: '2024-12-28', to: '2025-01-03' },
    previousPeriod: { from: '2024-12-21', to: '2024-12-27' },
  }
  const trainingGoal = { from: '2024-12-30', to: '2025-01-05', done: 3, target: 4 }
  const thisWeek = host => [...host.querySelectorAll('.tr-detail .tr-tile')].find(tile => tile.querySelector('.tr-tile-l')?.textContent === 'This week')

  it('shows only the shared tabs, the comments, and who assigned what', async () => {
    mocks.params = { id: 'u_lea' }
    const host = render(<TrainerPage />)
    await settle()
    expect(mocks.calls.some(c => c.startsWith('/api/trainer/member?id=u_lea'))).toBe(true)
    const tabs = [...host.querySelectorAll('.tr-tabs button')].map(b => b.textContent)
    expect(tabs).toEqual(['Overview', 'Workouts', 'Plan', 'You'])
    expect(host.textContent).toContain('Not shared: Body weight, Body measurements, Progress photos, Notes, Nutrition.')
    await click(byText(host, 'Workouts'))
    expect(host.textContent).toContain('Lovely bench')
    await click(byText(host, 'Plan'))
    expect(host.textContent).toContain('from Marco')
    expect(host.textContent).toContain('Assign a routine')
  })
  it('moves a routine from the member plan and reloads the shared week in place', async () => {
    mocks.params = { id: 'u_lea' }
    const memberPath = '/api/trainer/member'
    const detail = mocks.answers[memberPath]
    mocks.answers['POST /api/trainer/ops'] = () => {
      mocks.answers[memberPath] = { ...detail, plans: { ...detail.plans, week: { 3: ['tr_1'] } } }
      return Promise.resolve({ applied: true })
    }
    const host = render(<TrainerPage />)
    await settle()
    click(byText(host, 'Plan'))
    click(byText(host, 'Edit week plan'))
    const close = vi.fn()
    const sheet = render(mocks.sheets.at(-1)(close))
    const destination = sheet.querySelector('select[aria-label="Move Strong 5x5 from Monday"]')
    act(() => {
      destination.value = '3'
      destination.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(sheet.textContent).toContain('Current schedule: Strong 5x5')
    expect(sheet.textContent).toContain('Proposed schedule: Strong 5x5')
    expect(mocks.posts).toHaveLength(0)
    click(byText(sheet, 'Apply week changes'))
    await settle()

    expect(mocks.posts).toEqual([['/api/trainer/ops', { memberId: 'u_lea', ops: [
      { op: 'week.set', day: 1, ids: [], expectedIds: ['tr_1'] },
      { op: 'week.set', day: 3, ids: ['tr_1'], expectedIds: [] },
    ] }]])
    expect(close).toHaveBeenCalledOnce()
    expect(host.querySelector('.tr-week-grid .tr-day.on').textContent).toBe('WedStrong 5x5')
    expect(host.textContent).toContain('from Marco')
  })
  it('closes the open week editor when the member changes plan access to view only', async () => {
    mocks.params = { id: 'u_lea' }
    const host = render(<TrainerPage />)
    await settle()
    click(byText(host, 'Plan'))
    click(byText(host, 'Edit week plan'))
    const sheet = mocks.sheets.at(-1)

    const path = '/api/trainer/member'
    const detail = mocks.answers[path]
    mocks.answers[path] = { ...detail, levels: { ...detail.levels, plans: 'view' } }
    await act(async () => { window.dispatchEvent(new Event('online')) })

    expect(mocks.closedSheets).toContain(sheet)
    expect(byText(host, 'Edit week plan')).toBeUndefined()
    expect(host.querySelector('.tr-week-grid .tr-day.on').textContent).toBe('MonStrong 5x5')
  })
  it('compares workout days and opens the latest workout or the training plan for review', async () => {
    mocks.params = { id: 'u_lea' }
    mocks.answers['/api/trainer/member'].metrics.weeklyReview = { status: 'low', recentDays: 1, previousDays: 3 }
    const host = render(<TrainerPage />)
    await settle()
    expect(host.textContent).toContain('Weekly review')
    expect(host.textContent).toContain('Low frequency')
    expect(host.textContent).toContain('Workout days in the last 7 completed days1')
    expect(host.textContent).toContain('Workout days in the previous 7 days3')
    expect(host.querySelector('progress[aria-label="This week’s training goal"]')).toBeNull()
    expect(thisWeek(host).textContent).toBe('This week2 / 4done of planned')
    await click(byText(host, 'Review latest workout'))
    expect(host.querySelector('.tr-wo-h')?.getAttribute('aria-expanded')).toBe('true')
    await click(byText(host, 'Overview'))
    await click(byText(host, 'Review training plan'))
    expect(host.textContent).toContain('Strong 5x5')
  })
  it('shows both dated frequency periods and the separate weekly goal across a year boundary', async () => {
    mocks.params = { id: 'u_lea' }
    const detail = mocks.answers['/api/trainer/member']
    detail.metrics.weeklyReview = { status: 'steady', recentDays: 3, previousDays: 2, ...weeklyPeriods }
    detail.metrics.week = { done: 2, planned: 2 }
    detail.metrics.trainingGoal = trainingGoal
    const host = render(<TrainerPage />)
    await settle()

    const review = [...host.querySelectorAll('.tr-card')].find(card => card.querySelector('h3')?.textContent === 'Weekly review')
    expect(review.textContent).not.toContain('Low frequency')
    const [recent, previous] = review.querySelectorAll('.tr-line')
    expect(recent.querySelector('.tr-tile-s').textContent).toBe('28 Dec 2024 – 3 Jan 2025')
    expect(recent.querySelector('.tr-line-v').textContent).toBe('3')
    expect(previous.querySelector('.tr-tile-s').textContent).toBe('21 Dec 2024 – 27 Dec 2024')
    expect(previous.querySelector('.tr-line-v').textContent).toBe('2')
    const goal = host.querySelector('section[aria-label="This week’s training goal"]')
    expect(goal.textContent).toContain('30 Dec 2024 – 5 Jan 2025')
    expect(goal.textContent).toContain('3 of 4 sessions')
    const progress = goal.querySelector('progress')
    expect(progress.getAttribute('max')).toBe('4')
    expect(progress.getAttribute('value')).toBe('3')
    expect(progress.getAttribute('aria-valuetext')).toBe('3 of 4 sessions')
    expect(thisWeek(host).textContent).toBe('This week3Sessions')
  })
  it('keeps the legacy week summary when the projected goal cannot be shown', async () => {
    mocks.params = { id: 'u_lea' }
    mocks.answers['/api/trainer/member'].metrics.trainingGoal = { ...trainingGoal, target: 0 }
    const host = render(<TrainerPage />)
    await settle()
    expect(host.querySelector('progress[aria-label="This week’s training goal"]')).toBeNull()
    expect(thisWeek(host).textContent).toBe('This week2 / 4done of planned')
  })
  it('keeps the dates visible without counts or a frequency alert when history is insufficient', async () => {
    mocks.params = { id: 'u_lea' }
    mocks.answers['/api/trainer/member'].metrics.weeklyReview = { status: 'unknown', ...weeklyPeriods }
    const host = render(<TrainerPage />)
    await settle()

    const review = [...host.querySelectorAll('.tr-card')].find(card => card.querySelector('h3')?.textContent === 'Weekly review')
    expect(review.textContent).toContain('Unknown frequency')
    expect(review.textContent).toContain('There is not enough workout history for a comparison.')
    expect(review.textContent).not.toContain('Low frequency')
    expect([...review.querySelectorAll('.tr-line .tr-tile-s')].map(label => label.textContent)).toEqual([
      '28 Dec 2024 – 3 Jan 2025', '21 Dec 2024 – 27 Dec 2024',
    ])
    expect(review.querySelectorAll('.tr-line-v')).toHaveLength(0)
  })
  it.each(['metrics', 'plans'])('removes the weekly goal when %s access is withdrawn', async category => {
    mocks.params = { id: 'u_lea' }
    const path = '/api/trainer/member'
    const detail = mocks.answers[path]
    detail.metrics.weeklyReview = { status: 'steady', recentDays: 3, previousDays: 2, ...weeklyPeriods }
    detail.metrics.trainingGoal = trainingGoal
    const host = render(<TrainerPage />)
    await settle()
    const goal = () => host.querySelector('section[aria-label="This week’s training goal"]')
    expect(goal()).toBeTruthy()

    // Even an older projection carrying these fields must respect the current scopes.
    mocks.answers[path] = { ...detail, shared: detail.shared.filter(item => item !== category), levels: lv({ [category]: 'off' }) }
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await settle()

    expect(goal()).toBeNull()
    const panel = host.querySelector('.tr-detail')
    expect(panel.textContent).not.toContain('Low frequency')
    expect(panel.textContent.includes('28 Dec 2024 – 3 Jan 2025')).toBe(category === 'plans')
    expect(thisWeek(host)?.textContent).toBe(category === 'plans' ? 'This week2 / 4done of planned' : undefined)
  })
  it('hides frequency and both review actions without consent for their categories', async () => {
    mocks.params = { id: 'u_lea' }
    const detail = mocks.answers['/api/trainer/member']
    detail.metrics.weeklyReview = { status: 'low', recentDays: 1, previousDays: 3 }
    detail.shared = []
    detail.levels = lv({ metrics: 'off', workouts: 'off', plans: 'off' })
    const host = render(<TrainerPage />)
    await settle()
    const panel = host.querySelector('.tr-detail')
    expect(panel.textContent).toContain('Unknown frequency')
    expect(panel.textContent).not.toContain('Low frequency')
    expect(panel.textContent).not.toContain('Last workout')
    expect(byText(panel, 'Review latest workout')).toBeUndefined()
    expect(byText(panel, 'Review training plan')).toBeUndefined()
  })
  it('discards earlier notes and restarts workout paging when the student removes note access', async () => {
    mocks.params = { id: 'u_lea' }
    const path = '/api/trainer/member'
    const detail = mocks.answers[path]
    const [workout] = detail.workouts.list
    mocks.answers[path] = { ...detail, levels: lv({ notes: 'view' }), shared: [...detail.shared, 'notes'],
      workouts: { list: [{ ...workout, note: 'Student note before revocation' }], next: today } }
    const host = render(<TrainerPage />)
    await settle()
    await click(byText(host, 'Workouts'))
    await click(host.querySelector('.tr-wo-h'))
    expect(host.textContent).toContain('Student note before revocation')

    let finishRefresh
    const firstPage = new Promise(resolve => { finishRefresh = resolve })
    mocks.answers[path] = url => new URLSearchParams(url.split('?')[1]).has('before')
      ? { ...detail, workouts: { list: [{ ...workout, id: 'older', name: 'Older authorized workout' }], next: today } }
      : firstPage
    await click(byText(host, 'Show older'))
    await settle()

    expect(mocks.calls.filter(url => url.startsWith(path + '?')).map(url => new URLSearchParams(url.split('?')[1]).get('before')))
      .toEqual([null, today, null])
    expect(host.textContent).toContain('Older authorized workout')
    expect(host.textContent).not.toContain('Student note before revocation')
    expect(byText(host, 'Show older')).toBeUndefined()
    await act(async () => { finishRefresh({ ...detail, workouts: { list: [workout], next: today } }) })
    await click(host.querySelector('.tr-wo-h'))
    expect(host.textContent).toContain(workout.name)
    expect(host.textContent).not.toContain('Older authorized workout')
    expect(host.textContent).not.toContain('Student note before revocation')
  })
  it('revalidates on return, closes the workout sheet and ignores a late authorized page after revocation', async () => {
    mocks.params = { id: 'u_lea' }
    const path = '/api/trainer/member'
    const detail = mocks.answers[path]
    const [workout] = detail.workouts.list
    const paged = { ...detail, workouts: { list: [workout], next: today } }
    mocks.answers[path] = paged
    const host = render(<TrainerPage />)
    await settle()
    await click(byText(host, 'Workouts'))
    await click(byText(host, 'Comment'))
    const sheet = mocks.sheets.at(-1)
    expect(sheet).toBeTypeOf('function')

    let finishPage
    const delayedPage = new Promise(resolve => { finishPage = resolve })
    const { workouts, comments, ...withoutWorkouts } = detail
    const restricted = { ...withoutWorkouts, comments: [], levels: lv({ workouts: 'off' }), shared: ['metrics', 'plans'] }
    mocks.answers[path] = url => new URLSearchParams(url.split('?')[1]).has('before') ? delayedPage : restricted
    await click(byText(host, 'Show older'))

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    try { await act(async () => { document.dispatchEvent(new Event('visibilitychange')) }) }
    finally { visibility.mockRestore() }
    expect(byText(host, 'Workouts')).toBeUndefined()
    expect(host.textContent).not.toContain(workout.name)
    expect(mocks.closedSheets).toContain(sheet)

    await act(async () => { finishPage({ ...paged, workouts: { list: [{ ...workout, id: 'late' }], next: null } }) })
    expect(byText(host, 'Workouts')).toBeUndefined()
    expect(host.textContent).not.toContain(workout.name)
  })
  it('revalidates after reconnecting and hides the detail when sharing ended', async () => {
    mocks.params = { id: 'u_lea' }
    const host = render(<TrainerPage />)
    await settle()
    expect(byText(host, 'Workouts')).toBeTruthy()
    mocks.answers['/api/trainer/member'] = () => Promise.reject(Object.assign(new Error('Not shared'), { status: 403, data: { code: 'not-shared' } }))

    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(byText(host, 'Workouts')).toBeUndefined()
    expect(host.querySelector('[role="alert"]').textContent).toContain('They do not share that with you any more.')
  })
  it('closes a routine removal confirmation when plan access is withdrawn while the native app is away', async () => {
    mocks.params = { id: 'u_lea' }
    const host = render(<TrainerPage />)
    await settle()
    await click(byText(host, 'Plan'))
    await click(host.querySelector('button[aria-label="Remove Strong 5x5"]'))
    const sheet = mocks.confirmations.at(-1)
    expect(sheet.options.title).toBe('Remove Strong 5x5?')

    const { plans, ...detail } = mocks.answers['/api/trainer/member']
    mocks.answers['/api/trainer/member'] = { ...detail, levels: lv({ plans: 'off' }), shared: ['metrics', 'workouts'] }
    await act(async () => { await mocks.nativeActive() })

    expect(sheet.close).toHaveBeenCalledTimes(1)
    expect(byText(host, 'Plan')).toBeUndefined()
    expect(host.textContent).not.toContain('Strong 5x5')
    const [root] = mounted.splice(0)
    await act(async () => { root.unmount() })
    expect(mocks.removeNative).toHaveBeenCalledTimes(1)
  })
  it('corrects a workout, logs one and a check-in, each as the member allows', async () => {
    mocks.params = { id: 'u_lea' }
    const m = mocks.answers['/api/trainer/member']
    mocks.answers['/api/trainer/member'] = { ...m, levels: lv({ workouts: 'apply', measurements: 'suggest' }), shared: ['metrics', 'workouts', 'plans', 'measurements'],
      measurements: { entries: [], custom: [] },
      workouts: { list: [{ ...m.workouts.list[0], entries: [{ id: '0025', sets: [{ w: 60, r: 5, done: true }, { w: 60, r: 3, done: true }] }], _edit: { kind: 'trainer', name: 'Marco' } }], next: null } }
    mocks.answers['POST /api/trainer/ops'] = { ok: true, applied: 1, suggested: 0 }
    const host = render(<TrainerPage />)
    await settle()
    await click(byText(host, 'Workouts'))
    expect(host.textContent).toContain('Corrected by Marco')
    await click(byText(host, 'Correct'))
    const sheet = render(mocks.sheets.at(-1)(() => {}))
    expect(sheet.textContent).toContain('Correct this workout')
    const save = byText(sheet, 'Save')
    expect(save.disabled).toBe(true)                            // nothing changed yet
    const reps = sheet.querySelector('[aria-label="Set 2: reps"]')
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    await act(() => { set.call(reps, '5'); reps.dispatchEvent(new Event('input', { bubbles: true })) })
    await click(byText(sheet, 'Save'))
    expect(mocks.posts.at(-1)).toEqual(['/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'workout.edit', id: 'w1', sets: [{ e: 0, s: 1, ex: '0025', r: 5 }] }] }])
    // Log a workout: the button is there at "Change directly".
    await click(byText(host, 'Log a workout'))
    const add = render(mocks.sheets.at(-1)(() => {}))
    expect(add.textContent).toContain('For a session you ran together.')
    expect([...add.querySelectorAll('.tr-pick-i')].length).toBe(1)   // her recent exercise as a quick pick
    // Measurements at "Suggest": the button says so.
    await click(byText(host, 'Body'))
    await click(byText(host, 'Suggest a check-in'))
    const ms = render(mocks.sheets.at(-1)(() => {}))
    const waist = ms.querySelector('[aria-label="Waist"]')
    await act(() => { set.call(waist, '80'); waist.dispatchEvent(new Event('input', { bubbles: true })) })
    await click(byText(ms, 'Send'))
    expect(mocks.posts.at(-1)[1].ops[0]).toMatchObject({ op: 'measurement.put', values: { waist: 80 } })
  })
  it('says it plainly when the connection ended', async () => {
    mocks.params = { id: 'u_lea' }
    mocks.answers['/api/trainer/member'] = undefined
    delete mocks.answers['/api/trainer/member']
    const host = render(<TrainerPage />)
    await settle()
    expect(host.querySelector('[role=alert]')).toBeTruthy()
  })
})

describe('the gym lead', () => {
  it('sees the gym: its trainers, its members, who shares with them', async () => {
    mocks.config = { trainers: { on: true, roles: { trainer: false, lead: true } } }
    mocks.answers['/api/trainer/members'] = { today, members: [], leads: [{ id: 'g_1', name: 'FitBox' }] }
    mocks.answers['/api/gym'] = { gym: { id: 'g_1', name: 'FitBox', leads: ['Anna'] }, today, codes: [], leadMode: 'row',
      trainers: [{ id: 'u_marco', name: 'Marco', members: 1 }],
      members: [
        { member: { id: 'u_lea', name: 'Lea' }, trainers: [{ id: 'u_marco', name: 'Marco' }], sharesWithLead: true, levels: lv(), summary: { lastWorkout: today, streak: 2, flags: [] } },
        { member: { id: 'u_ruth', name: 'Ruth' }, trainers: [], sharesWithLead: false, levels: {}, summary: { flags: [] } },
      ] }
    const host = render(<TrainerPage />)
    await settle(); await settle()
    expect(host.querySelector('h1').textContent).toBe('FitBox')
    expect(host.textContent).toContain('Shares nothing with you')
    await click(byText(host, 'No trainer'))
    expect([...host.querySelectorAll('.tr-row-t')].map(n => n.textContent)).toEqual(['Ruth'])
    expect(host.querySelector('.tr-row-b').disabled).toBe(true)
  })
})
