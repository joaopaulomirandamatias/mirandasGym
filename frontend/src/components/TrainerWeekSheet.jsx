import { useId, useRef, useState } from 'react'
import { weekOrder, weekStartOf } from '../lib/format.js'
import { t } from '../lib/i18n.js'
import { sendOps, trainerError, weekdayName } from '../lib/trainer-api.js'
import { useUI } from '../store/useUI.js'
import { Button } from './ui.jsx'

const MAX_PER_DAY = 4
const routineKey = id => `${typeof id}:${id}`

function weekSnapshot(week) {
  return weekOrder().reduce((snapshot, day) => {
    const scheduled = week?.[day]
    snapshot[day] = scheduled == null || scheduled === '' ? [] : [].concat(scheduled)
    return snapshot
  }, {})
}

function canPlace(ids, id) {
  return ids.length < MAX_PER_DAY && !ids.includes(id)
}

export function TrainerWeekSheet({ member, plans, level, close, done }) {
  const toast = useUI(s => s.toast)
  const [original] = useState(() => weekSnapshot(plans.week))
  const [draft, setDraft] = useState(original)
  const [day, setDay] = useState(() => weekStartOf(plans))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sending = useRef(false)
  const gridId = useId()
  const order = weekOrder(weekStartOf(plans))
  const routines = plans.routines || []
  const byId = new Map(routines.map(routine => [routine.id, routine]))
  const name = id => byId.get(id)?.name || t('Unknown routine')
  const list = ids => ids.length ? ids.map(name).join(', ') : t('Rest')
  const changedDays = order.filter(d => original[d].length !== draft[d].length ||
    original[d].some((id, index) => id !== draft[d][index]))
  const available = routines.filter(routine => !draft[day].includes(routine.id))
  const canEdit = level === 'apply' || level === 'suggest'

  const add = id => setDraft(week => canPlace(week[day], id)
    ? { ...week, [day]: [...week[day], id] }
    : week)
  const remove = id => setDraft(week => ({ ...week, [day]: week[day].filter(item => item !== id) }))
  const move = (id, destination) => setDraft(week => {
    const target = week[destination]
    if (!target || !week[day].includes(id) || !canPlace(target, id)) return week
    return {
      ...week,
      [day]: week[day].filter(item => item !== id),
      [destination]: [...target, id],
    }
  })
  const reload = () => { close(); done?.() }

  async function save() {
    if (sending.current || !canEdit || !changedDays.length) return
    const ops = changedDays.map(day => ({ op: 'week.set', day, ids: draft[day], expectedIds: original[day] }))
    sending.current = true
    setBusy(true)
    setError('')
    let result
    try {
      result = await sendOps(member.id, ops)
    } catch (error) {
      const code = error?.data?.code
      if (code === 'week-changed' || code === 'no-routine') {
        toast(t('The week plan changed. Reload it before trying again.'))
        reload()
      } else if (['level', 'not-shared', 'not-found'].includes(code) || [401, 403, 404].includes(error?.status)) {
        toast(t('Your access to edit this week changed. Reload the student’s plan.'))
        reload()
      } else {
        setError(trainerError(error))
        sending.current = false
        setBusy(false)
      }
      return
    }
    toast(result.applied ? t('Week plan updated.') : t('Week changes sent. {0} decides.', member.name))
    reload()
  }

  if (!canEdit) return <>
    <h3>{t('Edit week plan')}</h3>
    <p role="status">{t('Your access to edit this week changed. Reload the student’s plan.')}</p>
    <Button onClick={reload}>{t('Close')}</Button>
  </>

  return <>
    <h3>{t('Edit week plan')}</h3>
    <p className="intg-lead">{t('Changes apply to the recurring week.')}</p>
    <div className="tr-week-grid">
      {order.map(d => <button key={d} type="button" className={'tr-day' + (d === day ? ' on' : '')}
        style={{ minHeight: 44, textAlign: 'start' }} aria-label={weekdayName(d)} aria-pressed={d === day}
        aria-describedby={`${gridId}-${d}`} disabled={busy} onClick={() => setDay(d)}>
        <span className="tr-day-n">{weekdayName(d).slice(0, 3)}</span>
        <span className="tr-day-r" id={`${gridId}-${d}`}>{list(draft[d])}</span>
      </button>)}
    </div>

    <div className="tr-card">
      <h4 className="tr-card-t">{weekdayName(day)}</h4>
      <p className="small muted">{t('Removing a routine from a day keeps it in the student’s routine list.')}</p>
      {!draft[day].length && <p className="tr-empty">{t('Rest')}</p>}
      {draft[day].map((id, index) => <div className="tr-line" key={index}>
        <span className="tr-line-t">{name(id)}</span>
        {byId.has(id) && <select className="field" style={{ width: 'auto', maxWidth: '100%' }}
          aria-label={t('Move {0} from {1}', name(id), weekdayName(day))} disabled={busy} value=""
          onChange={event => {
            if (event.target.value !== '') move(id, Number(event.target.value))
          }}>
          <option value="" disabled>{t('Move to…')}</option>
          {order.filter(d => d !== day).map(d => {
            const weekday = weekdayName(d)
            const label = draft[d].includes(id) ? t('{0} (already scheduled)', weekday)
              : draft[d].length >= MAX_PER_DAY ? t('{0} (full)', weekday) : weekday
            return <option key={d} value={d} disabled={!canPlace(draft[d], id)}>{label}</option>
          })}
        </select>}
        <Button size="sm" icon="xmark" disabled={busy}
          aria-label={t('Remove {0} from {1}', name(id), weekdayName(day))} onClick={() => remove(id)} />
      </div>)}
      {draft[day].length >= MAX_PER_DAY ? <p className="small muted">{t('This day already has four routines.')}</p>
        : available.length > 0 && <label className="tr-line">
          <span className="tr-line-t">{t('Add a routine to {0}', weekdayName(day))}</span>
          <select className="field" disabled={busy} value=""
            onChange={event => {
              const routine = available.find(routine => routineKey(routine.id) === event.target.value)
              if (routine) add(routine.id)
            }}>
            <option value="" disabled>{t('Choose a routine')}</option>
            {available.map(routine => <option key={routineKey(routine.id)} value={routineKey(routine.id)}>{routine.name}</option>)}
          </select>
        </label>}
      {!routines.length && <p className="tr-empty">{t('No routines yet.')}</p>}
    </div>

    {changedDays.length > 0 && <div className="tr-card" role="status">
      <h4 className="tr-card-t">{t('Review week changes')}</h4>
      {changedDays.map(d => <div className="tr-line" key={d}>
        <div>
          <strong>{weekdayName(d)}</strong>
          <div className="small muted">{t('Current schedule: {0}', list(original[d]))}</div>
          <div className="small">{t('Proposed schedule: {0}', list(draft[d]))}</div>
        </div>
      </div>)}
    </div>}
    {error && <p className="small" role="alert">{error}</p>}
    <div className="tr-wo-a">
      <Button disabled={busy} onClick={close}>{t('Cancel')}</Button>
      <Button variant="primary" disabled={busy || !changedDays.length} onClick={save}>
        {level === 'apply' ? t('Apply week changes') : t('Suggest week changes')}
      </Button>
    </div>
  </>
}

export default TrainerWeekSheet
