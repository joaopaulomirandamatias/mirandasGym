import { appBase } from './app-base.js'
import { BUDBOOST_SERVER } from './budboost.js'
import bundled from './budboost-exercise-tutorials.json'

const PATH = 'budboost-exercises/'
const REFRESH_MS = 5 * 60_000
let remote = null
let recheckAt = 0
let pending

export function tutorialMedia(id, published = remote) {
  const stem = (published ?? bundled)[id]
  if (typeof stem !== 'string') return null
  const base = stem === bundled[id] ? appBase() : `${BUDBOOST_SERVER}/`
  return `${base}${PATH}${stem}`
}

async function readPublished() {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(`${BUDBOOST_SERVER}/${PATH}tutorials-v1.json`, {
      credentials: 'omit', redirect: 'error', cache: 'no-cache', signal: controller.signal,
    })
    if (!response.ok) return
    const published = await response.json()
    if (!published || typeof published !== 'object' || Array.isArray(published)) return
    // The manifest supplies only filenames in the official media directory, never URLs.
    const entries = Object.entries(published)
    if (entries.every(([id, stem]) => typeof stem === 'string' &&
      /^\d{4,5}$/.test(id) && /^\d{4,5}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(stem) && stem.startsWith(`${id}-`))) {
      remote = Object.fromEntries(entries)
    }
  } catch { /* Keep the last valid list or the bundled tutorials when the app is offline. */ }
  finally { clearTimeout(timeout) }
}

export function refreshTutorials() {
  if (!BUDBOOST_SERVER || import.meta.env.VITE_BUDBOOST_CATALOGUE_MEDIA === '0') return null
  if (pending) return pending
  if (Date.now() < recheckAt) return Promise.resolve(remote)
  pending = readPublished().then(() => {
    pending = undefined
    recheckAt = Date.now() + REFRESH_MS
    return remote
  })
  return pending
}
