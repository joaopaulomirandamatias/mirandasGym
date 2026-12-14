// The trainer dashboard's pure helpers: who shows first, flags and changes in words, how an
// assignment will land, whether the dashboard shows at all. And the server's trainer write
// (api/trainers/ops.js) merging on a member's device like any second device's change, `_by` and all.
import { describe, expect, it, vi } from 'vitest'
import { sortMembers, flagText, changeText, changeLines, weekChangeRows, assignOutcome, assignResult, showsDashboard, trainerRoles, trainerError, initials, attentionOf, withdrawSuggestion } from './trainer-api.js'
import { _setLangState, t } from './i18n-core.js'
import ptBR from '../locales/pt-BR.js'
import { mergeStates } from './sync-merge.js'
import { applyOps, cleanOps } from '../../../api/trainers/ops.js'

const m = (id, name, summary = {}, extra = {}) => ({ grantId: 'g' + id, member: { id, name }, summary: { flags: [], ...summary }, ...extra })

it('sends the member and suggestion IDs, and preserves the server status if the student already decided', async () => {
  const conflict = { code: 'not-open', status: 'accepted' }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true, status: 'withdrawn' }))
    .mockResolvedValueOnce(Response.json(conflict, { status: 410 }))
  vi.stubGlobal('fetch', fetch)
  try {
    await expect(withdrawSuggestion('member-1', 'suggestion-1')).resolves.toEqual({ ok: true, status: 'withdrawn' })
    expect(fetch).toHaveBeenNthCalledWith(1, '/api/trainer/suggestion/withdraw', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ memberId: 'member-1', id: 'suggestion-1' }),
    }))
    await expect(withdrawSuggestion('member-1', 'suggestion-2')).rejects.toMatchObject({ status: 410, data: conflict })
  } finally {
    vi.unstubAllGlobals()
  }
})

describe('sortMembers', () => {
  it('alphabetizes two tied members when the attention order has no stats to distinguish them', () => {
    const rows = [{ member: { id: 'z', name: 'Zara' } }, { member: { id: 'a', name: 'Ana' } }]
    expect(sortMembers(rows).map(row => row.member.id)).toEqual(['a', 'z'])
  })
  const list = [
    m('a', 'Anna', { lastWorkout: '2026-11-04', streak: 3 }),
    m('b', 'Ben', { lastWorkout: '2026-10-20', streak: 0, flags: [{ kind: 'inactive', days: 16 }, { kind: 'missed', n: 2 }] }),
    m('c', 'Cleo', { lastWorkout: '2026-11-05', streak: 9, flags: [{ kind: 'pr', n: 1 }] }),
    m('d', 'Dan', {}, { paused: 'left-gym' }),
  ]
  it('puts who needs a nudge first and paused connections last', () => {
    expect(sortMembers(list).map(x => x.member.name)).toEqual(['Ben', 'Anna', 'Cleo', 'Dan'])
    expect(attentionOf(list[3])).toBe(-1)
  })
  it('sorts by name, last workout and streak, and searches', () => {
    expect(sortMembers(list, 'last').map(x => x.member.id)).toEqual(['c', 'a', 'b', 'd'])
    expect(sortMembers(list, 'streak').map(x => x.member.id)).toEqual(['c', 'a', 'b', 'd'])
    expect(sortMembers(list, 'name', 'le').map(x => x.member.id)).toEqual(['c'])
  })
  it('filters', () => {
    expect(sortMembers(list, 'name', '', 'pr').map(x => x.member.id)).toEqual(['c'])
    expect(sortMembers(list, 'name', '', 'attention').map(x => x.member.id)).toEqual(['b'])
    expect(sortMembers(list, 'name', '', 'inactive').map(x => x.member.id)).toEqual(['b'])
  })
})

describe('words', () => {
  it('flags', () => {
    expect(flagText({ kind: 'missed', n: 2 }).text).toBe('Missed 2 planned')
    expect(flagText({ kind: 'weight', delta: -1.2 }).text).toBe('-1.2 kg in 2 weeks')
    expect(flagText({ kind: 'weight', delta: 1.5 }).text).toBe('+1.5 kg in 2 weeks')
    expect(flagText({ kind: 'pr', n: 1, ex: ['c_x'] }, [{ id: 'c_x', name: 'Landmine' }]).text).toBe('PR: Landmine')
    expect(flagText({ kind: 'pr', n: 3 }).tone).toBe('good')
  })
  it('changes', () => {
    expect(changeText({ kind: 'routine.put', isNew: true, name: 'Legs' })).toBe('New routine: Legs')
    expect(changeText({ kind: 'week.add', day: 1, name: 'Legs' })).toBe('On Mondays: Legs')
    expect(changeText({ kind: 'bodyweight.put', w: 68.1, d: '2026-11-05' }, 'kg')).toBe('Weigh-in: 68.1 kg on 2026-11-05')
    // A custom exercise they already had is not news.
    expect(changeLines([{ kind: 'custom.put', kept: true, name: 'x' }, { kind: 'routine.remove', name: 'Push' }])).toEqual(['Routine removed: Push'])
  })
  it('assignments', () => {
    expect(assignOutcome({ plans: 'apply' })).toBe('applied')
    expect(assignOutcome({ plans: 'suggest' })).toBe('suggested')
    expect(assignOutcome({ plans: 'view' })).toBe('skipped')
    expect(assignResult({ applied: 2, suggested: 1, skipped: 0 })).toBe('2 added directly, 1 sent as a suggestion')
  })
  it('errors and initials', () => {
    expect(trainerError({ data: { code: 'not-shared' } })).toBe('They do not share that with you any more.')
    expect(initials('Lea Sommer')).toBe('LS')
    expect(initials('lea')).toBe('L')
  })
  it('explains a stale week in the active language and keeps the undo conflict distinct', () => {
    const conflict = { status: 409, data: { code: 'week-changed' }, message: 'Conflict' }
    expect(trainerError(conflict)).toBe('The week plan changed. Reload it before trying again.')

    _setLangState('pt-BR', ptBR)
    try {
      expect(trainerError(conflict)).toBe('O plano da semana mudou. Confira a agenda atualizada antes de tentar de novo.')
      expect(trainerError({ status: 409, data: { code: 'changed-since' } })).toContain('Desfazer')
      expect(t('Edit week plan')).toBe('Editar plano semanal')
      expect(t('Remove {0} from {1}', 'Costas', 'Sábado')).toBe('Tirar Costas da agenda de Sábado')
    } finally {
      _setLangState('en', {})
    }
  })
})

describe('weekly change summaries', () => {
  const suggestion = (day, before, after) => ({ kind: 'week.set', day, name: after[0], week: { before, after } })

  it('orders days from the student’s week start and preserves the order of routines', () => {
    const summary = [
      suggestion(0, [], ['Full body', 'Core']),
      suggestion(6, ['Legs', '', 'Core', 'Push', 'Pull'], []),
      suggestion(2, ['Power'], ['Mobility']),
    ]
    expect(weekChangeRows(summary, 6)).toEqual({
      rows: [
        { day: 6, label: 'Saturday', before: 'Legs, Unknown routine, Core, Push, Pull', after: 'Rest' },
        { day: 0, label: 'Sunday', before: 'Rest', after: 'Full body, Core' },
        { day: 2, label: 'Tuesday', before: 'Power', after: 'Mobility' },
      ],
      lines: [],
    })
    expect(weekChangeRows(summary, 0).rows.map(row => row.day)).toEqual([0, 2, 6])
    expect(weekChangeRows(summary).rows.map(row => row.day)).toEqual([2, 6, 0])
  })

  it('shows the ordinary summary for earlier servers and malformed comparisons', () => {
    const summary = [
      suggestion(5, ['Legs'], ['Power', 'Core']),
      { kind: 'week.set', day: 1, name: 'Old schedule' },
      suggestion(3, ['Legs', null], ['Mobility']),
      { kind: 'week.set', day: 4, week: { before: ['Push'] } },
      { kind: 'bodyweight.put', d: '2026-11-05', w: 140 },
    ]
    expect(weekChangeRows(summary, 1, 'lb')).toEqual({
      rows: [{ day: 5, label: 'Friday', before: 'Legs', after: 'Power, Core' }],
      lines: ['Monday: Old schedule', 'Wednesday: Mobility', 'Thursday: rest day', 'Weigh-in: 140 lb on 2026-11-05'],
    })
    expect(weekChangeRows(null)).toEqual({ rows: [], lines: [] })
  })

  it('localizes the day, rest and the missing-routine placeholder in pt-BR', () => {
    _setLangState('pt-BR', ptBR)
    try {
      const { rows: [row] } = weekChangeRows([suggestion(5, [''], [])])
      expect(row).toEqual({ day: 5, label: 'Sexta-feira', before: 'Rotina desconhecida', after: 'Descanso' })
      expect(t('Schedule when suggested: {0}', row.before)).toBe('Agenda no momento da sugestão · Rotina desconhecida')
    } finally {
      _setLangState('en', {})
    }
  })
})

describe('showsDashboard', () => {
  it('only for a trainer or gym lead on a server with trainers on', () => {
    expect(showsDashboard(null)).toBe(false)
    expect(showsDashboard({ trainers: { on: true, roles: { trainer: false, lead: false } } })).toBe(false)
    expect(showsDashboard({ trainers: { on: true, roles: { trainer: true, lead: false } } })).toBe(true)
    expect(showsDashboard({ trainers: { on: true, roles: { trainer: false, lead: true } } })).toBe(true)
    expect(trainerRoles({ trainers: { on: false, roles: { trainer: true } } }).trainer).toBe(false)
  })
})

describe('a trainer change merges on the member’s device like a second device', () => {
  it('keeps the routine with its _by label and the phone’s own offline edit of another field', () => {
    const base = { unit: 'kg', routines: [{ id: 'r1', name: 'Push', ex: [{ id: 'bench' }], _ts: 10 }], week: {}, workouts: [], bodyweight: [] }
    const server = JSON.parse(JSON.stringify(base))
    applyOps(server, cleanOps([{ op: 'routine.put', id: 'r1', routine: { name: 'Push', ex: [{ id: 'bench' }, { id: 'dip' }] } }]), { by: { id: 'u_marco', name: 'Marco' }, t: 100 })
    // Meanwhile the phone renamed it, offline, later.
    const phone = JSON.parse(JSON.stringify(base))
    phone.routines[0] = { ...phone.routines[0], name: 'Push day', _ts: 200, _f: { name: 200 } }
    const merged = mergeStates(phone, server)
    const r = merged.routines.find(x => x.id === 'r1')
    expect(r.name).toBe('Push day')
    expect(r.ex.map(e => e.id)).toEqual(['bench', 'dip'])
    expect(r._by).toMatchObject({ kind: 'trainer', name: 'Marco' })
  })
})
