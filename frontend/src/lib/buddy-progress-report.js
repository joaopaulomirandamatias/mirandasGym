import { progressMilestones, progressReportPeriods } from '../../../api/coach/core/progress-report-periods.js'
import { validProgressDay, validProgressZone } from '../../../api/coach/core/progress-periods.js'
import { todayISO } from './format.js'

export function buddyProgressReport(profile, { period = 'week', today = todayISO(), anchor = today } = {}) {
  return progressReportPeriods(profile, { period, today, anchor })
}

export function buddyProgressMilestones(visibleProfile, today = todayISO()) {
  return progressMilestones(visibleProfile, today)
}

export function progressAnalysisSelection(search) {
  const params = new URLSearchParams(search)
  const period = params.get('period')
  const start = params.get('start')
  const timeZone = params.get('timeZone')
  if ((period !== 'week' && period !== 'month') || !validProgressDay(start) || !validProgressZone(timeZone)) return null
  if (period === 'month' && !start.endsWith('-01')) return null
  return { period, start, timeZone }
}

export function progressAnalysisLink(period, start, timeZone) {
  if ((period !== 'week' && period !== 'month') || !validProgressDay(start)) return null
  const params = new URLSearchParams({ period, start })
  if (timeZone) {
    params.set('timeZone', timeZone)
    return '/buddy?' + params
  }
  params.set('analysis', '1')
  return '/central?' + params
}
