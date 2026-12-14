// "Performance report (PDF)": pick a stretch of days, get everything it adds up to on paper
// (lib/report-print.js). Opened from Stats, History and Settings > Data.
import { useState } from 'react'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { currentAppAccess } from '../lib/plan-exercise-access.js'
import { planHistoryState, planHistoryWindow } from '../lib/plan-history-access.js'
import { t, tn } from '../lib/i18n.js'
import { todayISO, fmtDate } from '../lib/format.js'
import { reportRange, inRange } from '../lib/report.js'
import { printReport } from '../lib/report-print.js'
import { useNutritionLink } from './SisterApps.jsx'
import { daysIn } from '../lib/sister-nutrition.js'
import { Button, Segmented, Row } from './ui.jsx'
import DateField from './DateField.jsx'

export function ReportSheet({ close, fromHistory = false }) {
  const state = useStore(s => s.S)
  const access = useStore(currentAppAccess)
  const today = todayISO()
  const limit = fromHistory ? planHistoryWindow(access, today) : null
  const S = planHistoryState(state, limit)
  const [range, setRange] = useState('4w')
  const [from, setFrom] = useState(() => reportRange('4w', { today }).from)
  const [to, setTo] = useState(today)
  const selected = limit && range === '3m' ? '4w' : range
  const requested = reportRange(selected, { from, to, today })
  const r = limit ? reportRange('custom', {
    from: requested.from < limit.from ? limit.from : requested.from,
    to: requested.to < limit.from ? limit.from : requested.to,
    today,
  }) : requested
  const count = inRange(S, r).length
  // openNutrition, when this device is linked and the report is allowed to show it: the days are
  // fetched while the sheet is open (printing has to start from the tap, it cannot wait on the network).
  const food = useNutritionLink({ from: r.from, to: r.to })
  const withFood = !!food && food.show.report !== false
  const make = () => {
    const owner = useStore.getState().user?.name || ''
    close()
    printReport(S, { range: limit ? 'custom' : range, from: r.from, to: r.to, owner,
      historyFrom: limit?.from, nutrition: withFood ? daysIn(food, r.from, r.to) : null })
  }
  return <>
    <h3>{t('Performance report')}</h3>
    <div className="muted small" style={{ marginBottom: 12 }}>
      {t('Your training on paper: totals, charts, new bests and every set. Frame it, print it or send it to your coach.')}
    </div>
    <Segmented value={selected} onChange={setRange} options={[
      { value: '7d', label: t('7 days') },
      { value: '4w', label: t('4 weeks') },
      ...(!limit ? [{ value: '3m', label: t('3 months') }] : []),
      { value: 'custom', label: t('Custom') },
    ]} />
    {selected === 'custom' && <div style={{ marginTop: 10 }}>
      <Row icon="calendar" title={t('From')}>
        <DateField compact value={limit ? r.from : from} min={limit?.from} max={limit ? r.to : to || today} onChange={setFrom} label={t('From')} /></Row>
      <Row icon="calendar" title={t('To')}>
        <DateField compact value={limit ? r.to : to} min={limit ? r.from : from} max={today} onChange={setTo} label={t('To')} /></Row>
    </div>}
    <div className="small dim" style={{ margin: '10px 2px 14px' }} data-report-summary>
      {(r.from === r.to ? fmtDate(r.from, true, true) : fmtDate(r.from, false, true) + ' – ' + fmtDate(r.to, false, true)) + ' · ' + tn('{0} workout', '{0} workouts', count)}
      {withFood && <><br />{t('With your nutrition from openNutrition.')}</>}
    </div>
    <Button variant="primary" icon="note" onClick={make}>{t('Create PDF')}</Button>
  </>
}

export const reportSheet = () => useUI.getState().openSheet(close => <ReportSheet close={close} />)
export const historyReportSheet = () => useUI.getState().openSheet(close => <ReportSheet close={close} fromHistory />)
