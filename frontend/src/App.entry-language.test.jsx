// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from './App.jsx'
import { hideBoot } from './lib/boot.js'
import { getLang, onLangChange } from './lib/i18n.js'
import { freshState, useStore } from './store/useStore.js'

const dictionary = vi.hoisted(() => ({ requested: Promise.withResolvers(), release: Promise.withResolvers() }))
vi.mock('./locales/pt-BR.js', async original => {
  dictionary.requested.resolve()
  await dictionary.release.promise
  return original()
})
vi.mock('./lib/brand.js', async original => ({ ...(await original()), BUD_BRANDING: true }))
vi.mock('./lib/boot.js', () => ({ hideBoot: vi.fn() }))

globalThis.IS_REACT_ACT_ENVIRONMENT = true

it('waits for Portuguese at sign-in even when an expired profile used another language', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const previous = useStore.getState()
  const previousHash = window.location.hash
  const previousLanguage = document.documentElement.lang
  const previousDirection = document.documentElement.dir
  const saved = { ...freshState(), lang: 'es', langAuto: false }
  try {
    localStorage.setItem('gym_guest', '1')
    useStore.setState({ S: saved, user: null, ready: true,
      config: { default_lang: 'pt-BR', allow_guest: false, signed_in: false } })
    expect(useStore.getState().isGuest()).toBe(false)
    useStore.getState().setGuest(true)
    expect(useStore.getState().isGuest()).toBe(false)
    expect(localStorage.getItem('gym_guest')).toBeNull()
    window.location.hash = '#/entrar'
    await act(async () => { root.render(<App />) })
    await dictionary.requested.promise
    expect(host.querySelector('#login-title')).toBeNull()
    expect(hideBoot).not.toHaveBeenCalled()

    const active = Promise.withResolvers()
    const unsubscribe = onLangChange(() => { if (getLang() === 'pt-BR') active.resolve() })
    await act(async () => {
      dictionary.release.resolve()
      await active.promise
    })
    unsubscribe()
    expect(host.querySelector('#login-title')?.textContent).toBe('Entre no BudBoost')
    expect(hideBoot).toHaveBeenCalledOnce()
    expect(useStore.getState().S).toMatchObject({ lang: 'es', langAuto: false })
  } finally {
    dictionary.release.resolve()
    act(() => root.unmount())
    host.remove()
    useStore.setState(previous)
    localStorage.removeItem('gym_guest')
    window.location.hash = previousHash
    document.documentElement.lang = previousLanguage
    document.documentElement.dir = previousDirection
  }
})
