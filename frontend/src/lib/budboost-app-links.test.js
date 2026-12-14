import { expect, it, vi } from 'vitest'
import { budboostAppLink, budboostAppLinkFromUrl, listenForAppLinks } from './budboost-app-links.js'

const CODE = 'A'.repeat(22)
const PAYLOAD = '1.j.e30'
const challenge = budboostAppLink('challenge', CODE)
const routine = budboostAppLink('routine', PAYLOAD)

it('round-trips only the two verified HTTPS entry paths with their canonical fragments', () => {
  expect(challenge).toBe('https://budboost.com.br/abrir/desafios#/desafios?convite=' + CODE)
  expect(routine).toBe('https://budboost.com.br/abrir/rotina#/r/' + PAYLOAD)
  expect(budboostAppLinkFromUrl(challenge)).toEqual({ kind: 'challenge', code: CODE })
  expect(budboostAppLinkFromUrl(routine)).toEqual({ kind: 'routine', payload: PAYLOAD })
  for (const invalid of [
    challenge.replace('https:', 'http:'),
    challenge.replace('https:', 'opengym:'),
    challenge.replace('budboost.com.br', 'budboost.com.br.example.test'),
    challenge.replace('budboost.com.br', 'www.budboost.com.br'),
    challenge.replace('://', '://usuario@'),
    challenge.replace('com.br', 'com.br:9999'),
    challenge.replace('/abrir/desafios', '/outro/desafios'),
    challenge.replace('/abrir/desafios', '/abrir/../abrir/desafios'),
    challenge.replace('/abrir/desafios', '/abrir/desafios/'),
    challenge.replace('/abrir/desafios', '/abrir/desafios?'),
    challenge + '&convite=' + CODE,
    routine.replace('/abrir/rotina', '/abrir/desafios'),
    routine.replace('#/r/', '#/plan/'),
    routine + 'X'.repeat(16000),
    routine + '?redirect=https://example.test/',
    routine.replace('#', '?payload='),
  ]) expect(budboostAppLinkFromUrl(invalid), invalid.slice(0, 180)).toBeNull()
  expect(budboostAppLink('challenge', 'invalid')).toBeNull()
})

function mockApp() {
  let listener, launch
  const remove = vi.fn()
  return {
    app: {
      addListener: vi.fn(async (_name, handle) => { listener = handle; return { remove } }),
      getLaunchUrl: () => new Promise(resolve => { launch = resolve }),
    },
    notify: url => listener({ url }),
    launch: url => launch({ url }),
    remove,
  }
}

it('handles a cold link once across both Capacitor callbacks and removes its subscription', async () => {
  const f = mockApp()
  const open = vi.fn(() => true)
  const close = listenForAppLinks(f.app, open)
  await vi.waitFor(() => expect(f.app.addListener).toHaveBeenCalledWith('appUrlOpen', expect.any(Function)))
  f.launch(challenge)
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith(challenge))
  f.notify(challenge)
  expect(open).toHaveBeenCalledTimes(1)
  close()
  f.notify(routine)
  expect(open).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(f.remove).toHaveBeenCalledTimes(1))
})

it('a recent valid event takes precedence over a delayed startup URL', async () => {
  const f = mockApp()
  const open = vi.fn(url => !!budboostAppLinkFromUrl(url))
  const close = listenForAppLinks(f.app, open)
  await vi.waitFor(() => expect(f.app.addListener).toHaveBeenCalledTimes(1))
  f.notify('https://evil.test/abrir/desafios')
  f.notify(challenge)
  f.launch(routine)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(open.mock.calls.flat()).toEqual(['https://evil.test/abrir/desafios', challenge])
  close()
})
