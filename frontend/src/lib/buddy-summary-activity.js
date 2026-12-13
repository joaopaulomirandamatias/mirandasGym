import { useStore } from '../store/useStore.js'
import { api } from './api.js'
import { MOBILE } from './mobile.js'

const EVENTS = new Set(['weekly-report', 'monthly-report', 'next-workout-start'])

export async function recordBuddySummaryActivity(event, expectedAccountId) {
  if (!EVENTS.has(event) || !expectedAccountId || (!MOBILE && globalThis.navigator?.onLine === false)) return false
  const { ready, user, tourSandbox, sync, config } = useStore.getState()
  if (!ready || user?.id !== expectedAccountId || tourSandbox || sync?.held || sync?.auth || config?.buddySummaryActivity !== true) return false

  try {
    const result = await api('/api/buddy/summary-activity', {
      method: 'POST',
      body: JSON.stringify({ event }),
      timeout: 3000,
      redirect: 'error',
    })
    return result?.ok === true
  } catch {
    return false
  }
}
