// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CommunityRulesButton, publishWithRules } from './CommunityRules.jsx'

const mocks = vi.hoisted(() => ({ api: vi.fn(), userId: '', sheets: [], listeners: new Set() }))
vi.mock('../lib/api.js', () => ({ api: mocks.api, remoteAuth: () => null }))
vi.mock('../store/useStore.js', () => ({ useStore: { getState: () => ({ user: { id: mocks.userId } }) } }))
vi.mock('../store/useUI.js', () => ({ useUI: {
  getState: () => ({
    openSheet(render) {
      const id = 'rules-dialog'
      mocks.sheets.push({ id, render })
      return { id, close() {
        mocks.sheets = []
        for (const listener of mocks.listeners) listener({ sheets: mocks.sheets })
      } }
    },
  }),
  subscribe(listener) { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener) },
} }))

const original = { v: 1, hash: 'a'.repeat(64), text: 'Respeite as outras pessoas.' }
const updated = { v: 2, hash: 'b'.repeat(64), text: 'Proteja também as imagens de colegas.' }
const response = (rules, accepted = false) => ({ accepted, rules })
const serverError = (code, rules) => Object.assign(new Error(code), { data: { code, rules } })
let root, host

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  mocks.api.mockReset()
  mocks.userId = 'athlete-a'
  mocks.sheets = []
  mocks.listeners.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

async function showRules() {
  await vi.waitFor(() => expect(mocks.sheets).toHaveLength(1))
  await act(async () => root.render(mocks.sheets[0].render()))
}
const button = label => [...host.querySelectorAll('button')].find(item => item.textContent.trim() === label)
const click = label => act(async () => button(label).click())

it('saves the displayed version before sending the original publication', async () => {
  const send = vi.fn(async () => ({ published: true }))
  mocks.api.mockResolvedValueOnce(response(original)).mockResolvedValueOnce(response(original, true))
  const attempt = publishWithRules(send)
  await showRules()
  expect(host.textContent).toContain(original.text)
  expect(send).not.toHaveBeenCalled()
  await click('Aceitar regras')
  await expect(attempt).resolves.toEqual({ published: true })
  expect(mocks.api.mock.calls).toEqual([
    ['/api/community-rules', { cache: 'no-store' }],
    ['/api/community-rules', { method: 'POST', body: JSON.stringify({ accepted: true, v: original.v, hash: original.hash }) }],
  ])
  expect(send).toHaveBeenCalledTimes(1)
  expect(mocks.listeners.size).toBe(0)
})

it('cancels publication without saving acceptance when the dialog is dismissed', async () => {
  mocks.api.mockResolvedValueOnce(response(original))
  const send = vi.fn()
  const attempt = publishWithRules(send).catch(error => error)
  await showRules()
  await act(async () => { for (const listener of mocks.listeners) listener({ sheets: [] }) })
  expect((await attempt).message).toContain('Aceite as regras')
  expect(mocks.api).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})

it('shows and re-asks for a changed version instead of accepting it automatically', async () => {
  const send = vi.fn()
  mocks.api.mockResolvedValueOnce(response(original))
    .mockRejectedValueOnce(serverError('community-rules-changed', updated))
    .mockResolvedValueOnce(response(updated, true))
  const attempt = publishWithRules(send)
  await showRules()
  await click('Aceitar regras')
  expect(host.textContent).toContain(updated.text)
  expect(host.querySelector('[role="alert"]').textContent).toContain('Leia a nova versão')
  expect(send).not.toHaveBeenCalled()
  await click('Aceitar regras')
  await attempt
  expect(JSON.parse(mocks.api.mock.calls[2][1].body)).toEqual({ accepted: true, v: updated.v, hash: updated.hash })
  expect(send).toHaveBeenCalledTimes(1)
})

it('does not accept or publish under another account while a draft is waiting', async () => {
  const send = vi.fn()
  mocks.api.mockResolvedValueOnce(response(original))
  const attempt = publishWithRules(send).catch(error => error)
  await showRules()
  mocks.userId = 'athlete-b'
  await click('Aceitar regras')
  expect(host.querySelector('[role="alert"]').textContent).toContain('a conta mudou')
  await click('Agora não')
  expect(await attempt).toBeInstanceOf(Error)
  expect(mocks.api).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})

it('offers the current rules after the server rejects an outdated acceptance at publication time', async () => {
  const send = vi.fn().mockRejectedValueOnce(serverError('community-rules-required', updated)).mockResolvedValueOnce({ published: true })
  mocks.api.mockResolvedValueOnce(response(original, true)).mockResolvedValueOnce(response(updated)).mockResolvedValueOnce(response(updated, true))
  const attempt = publishWithRules(send)
  await showRules()
  expect(host.textContent).toContain(updated.text)
  expect(send).toHaveBeenCalledTimes(1)
  await click('Aceitar regras')
  await expect(attempt).resolves.toEqual({ published: true })
  expect(send).toHaveBeenCalledTimes(2)
})

it('lets people reopen rules they accepted on another device', async () => {
  mocks.api.mockResolvedValueOnce(response(updated, true))
  await act(async () => root.render(<CommunityRulesButton />))
  await click('Regras da comunidade')
  await showRules()
  expect(host.textContent).toContain(updated.text)
  expect(button('Aceitar regras')).toBeUndefined()
  await click('Fechar')
  expect(mocks.api).toHaveBeenCalledTimes(1)
})
