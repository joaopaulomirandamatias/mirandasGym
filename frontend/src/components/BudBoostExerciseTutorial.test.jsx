// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { _setLangState } from '../lib/i18n-core.js'
import { EXIDX } from '../lib/exercises.js'
import { exerciseDetailSheet } from '../sheets.jsx'
import { useUI } from '../store/useUI.js'
import BudBoostExerciseTutorial from './BudBoostExerciseTutorial.jsx'

let root, host
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const config = vi.hoisted(() => ({ officialServer: null }))
vi.mock('../lib/budboost.js', () => ({ get BUDBOOST_SERVER() { return config.officialServer } }))

beforeEach(() => {
  vi.stubEnv('VITE_BUDBOOST_CATALOGUE_MEDIA', 'wger')
  _setLangState('pt-BR', {}, null, null)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useUI.setState({ sheets: [] })
  window.history.replaceState({}, '', '/')
  _setLangState('en', {}, null, null)
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  config.officialServer = null
})

const render = exId => act(() => root.render(<BudBoostExerciseTutorial exId={exId}><div data-existing-media /></BudBoostExerciseTutorial>))
const toggle = () => act(() => host.querySelector('button').click())

it('opens a 9:16 tutorial on demand and removes the existing media while the player is open', () => {
  window.history.replaceState({}, '', '/gym/index.html#/exercises')
  render('0274')
  expect(host.querySelector('[data-existing-media]')).not.toBeNull()
  expect(host.querySelector('video, img')).toBeNull()
  const button = host.querySelector('button')
  expect(button.getAttribute('aria-expanded')).toBe('false')

  toggle()
  const player = host.querySelector('video')
  expect(host.querySelector('[data-existing-media]')).toBeNull()
  expect(player.getAttribute('src')).toBe('/gym/budboost-exercises/0274-crunch-floor.mp4')
  expect(player.getAttribute('poster')).toBe('/gym/budboost-exercises/0274-crunch-floor.webp')
  expect(Number(player.getAttribute('width')) / Number(player.getAttribute('height'))).toBe(9 / 16)
  expect(player.hasAttribute('controls')).toBe(true)
  expect(player.hasAttribute('playsinline')).toBe(true)
  expect(player.getAttribute('preload')).toBe('none')
  expect(player.hasAttribute('autoplay')).toBe(false)
  expect(button.getAttribute('aria-expanded')).toBe('true')
  expect(document.getElementById(player.getAttribute('aria-describedby')).textContent).toBe('Os ângulos ilustram o movimento da animação.')

  toggle()
  expect(host.querySelector('video')).toBeNull()
  expect(host.querySelector('[data-existing-media]')).not.toBeNull()
})

it('uses app-local paths at the root and opens the English controls without autoplay', () => {
  window.history.replaceState({}, '', '/index.html#/exercises')
  _setLangState('en', {}, null, null)
  render('0274')
  expect(host.querySelector('button').textContent).toBe('View video tutorial')
  toggle()
  expect(host.querySelector('video').getAttribute('src')).toBe('/budboost-exercises/0274-crunch-floor.mp4')
  expect(host.querySelector('video').getAttribute('aria-label')).toBe('Exercise video tutorial')
})

it('keeps the existing media by itself for other exercises and in media-free builds', () => {
  render('0275')
  expect(host.querySelector('[data-existing-media]')).not.toBeNull()
  expect(host.querySelector('button, video')).toBeNull()
  vi.stubEnv('VITE_BUDBOOST_CATALOGUE_MEDIA', '0')
  render('0274')
  expect(host.querySelector('[data-existing-media]')).not.toBeNull()
  expect(host.querySelector('button, video')).toBeNull()
})

it('links each tutorial only in its corresponding built-in exercise sheet', () => {
  const show = exercise => {
    exerciseDetailSheet(exercise)
    const sheet = useUI.getState().sheets.at(-1)
    act(() => root.render(sheet.render(() => {})))
  }
  show(EXIDX['0274'])
  expect(host.querySelector('.budboost-exercise-tutorial button')?.textContent).toBe('Ver vídeo tutorial')
  show(EXIDX['0405'])
  act(() => host.querySelector('.budboost-exercise-tutorial button').click())
  const player = host.querySelector('.budboost-exercise-tutorial video')
  expect(player.getAttribute('src')).toBe('/budboost-exercises/0405-seated-dumbbell-press.mp4')
  expect(player.getAttribute('poster')).toBe('/budboost-exercises/0405-seated-dumbbell-press.webp')
  show(EXIDX['0025'])
  expect(host.querySelector('.budboost-exercise-tutorial')).toBeNull()
  show({ id: '0274', n: 'Imported custom', custom: true, bp: 'waist', eq: 'body weight', sm: [] })
  expect(host.querySelector('.budboost-exercise-tutorial')).toBeNull()
})

it('adds a published tutorial to an existing sheet without installing new media', async () => {
  config.officialServer = 'https://budboost.com.br'
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ '0025': '0025-new-tutorial' }) }))
  await act(async () => root.render(<BudBoostExerciseTutorial exId="0025"><div data-existing-media /></BudBoostExerciseTutorial>))
  expect(host.querySelector('button').textContent).toBe('Ver vídeo tutorial')
  expect(host.querySelector('video')).toBeNull()
  toggle()
  expect(host.querySelector('video').getAttribute('src')).toBe('https://budboost.com.br/budboost-exercises/0025-new-tutorial.mp4')
  expect(host.querySelector('video').getAttribute('poster')).toBe('https://budboost.com.br/budboost-exercises/0025-new-tutorial.webp')
})
