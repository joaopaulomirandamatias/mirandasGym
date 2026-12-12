// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BuddyProgressEmailSettings from './BuddyProgressEmailSettings.jsx'
import { useStore } from '../store/useStore.js'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../lib/api.js', async importOriginal => ({ ...await importOriginal(), api }))
vi.mock('../lib/format.js', async importOriginal => ({ ...await importOriginal(), localTZ: () => 'America/Belem' }))

const ENDPOINT = '/api/buddy/progress/email'
const MASK = 'a…@e…'
const CODE = 'mock_Test_Code-Ab123xy'
const OFF = { emailMasked: MASK, verified: false, cadence: 'off', timeZone: null }
const VERIFIED = { ...OFF, verified: true }
const ACTIVE = { ...VERIFIED, cadence: 'weekly', timeZone: 'America/Belem' }
let root, container
globalThis.IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => {
  api.mockReset()
  api.mockResolvedValue(OFF)
  useStore.setState({ user: { id: 'user-a' } })
})
afterEach(() => {
  if (root) act(() => root.unmount())
  container?.remove()
  root = container = null
  useStore.setState({ user: null })
})

const show = userId => root.render(<MemoryRouter><BuddyProgressEmailSettings key={userId} userId={userId} pt /></MemoryRouter>)
async function mount() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => show('user-a'))
}

function find(text) {
  return [...container.querySelectorAll('button')].find(item => item.textContent.trim() === text)
}
const click = text => act(async () => { find(text).click() })
const writes = () => api.mock.calls.filter(([, options]) => options?.method)
const sent = (path, method, body) => [path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }]

function typeCode(value = CODE) {
  act(() => {
    const input = container.querySelector('input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function chooseFrequency(cadence) {
  act(() => {
    const select = container.querySelector('select')
    select.value = cadence
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('Buddy progress email preferences', () => {
  it('loads only status until a deliberate request, then verifies and activates as separate writes', async () => {
    await mount()
    expect(api.mock.calls).toEqual([[ENDPOINT]])
    expect(container.textContent).toContain(MASK)
    expect(find('Ativar resumos por e-mail')).toBeUndefined()

    api.mockResolvedValueOnce({ ...OFF, expiresAt: Date.now() + 15 * 60000 })
    await click('Enviar código')
    expect(writes()).toEqual([sent(ENDPOINT + '/verify/request', 'POST', {})])
    expect(container.textContent).toContain('Código enviado. Válido até')
    expect(find('Confirmar código').disabled).toBe(true)

    api.mockResolvedValueOnce(VERIFIED)
    typeCode(CODE)
    expect(container.querySelector('input').value).toBe(CODE)
    expect(container.textContent).not.toContain(CODE)
    await click('Confirmar código')
    expect(writes()).toHaveLength(2)
    expect(writes()[1]).toEqual(sent(ENDPOINT + '/verify/confirm', 'POST', { code: CODE }))
    expect(container.querySelector('input')).toBeNull()
    expect(container.textContent).toContain('Envio desativado')

    chooseFrequency('both')
    api.mockResolvedValueOnce({ ...ACTIVE, cadence: 'both' })
    await click('Ativar resumos por e-mail')
    expect(writes()[2]).toEqual(sent(ENDPOINT, 'PUT', { cadence: 'both', timeZone: 'America/Belem' }))
    expect(container.textContent).toContain(MASK + ' · Semanal e mensal')
  })

  it('can confirm a code sent before the page was reloaded', async () => {
    await mount()
    typeCode()
    api.mockResolvedValueOnce(VERIFIED)
    await click('Confirmar código')
    expect(writes()).toEqual([sent(ENDPOINT + '/verify/confirm', 'POST', { code: CODE })])
  })

  it('deactivates notifications and clears proof', async () => {
    api.mockResolvedValueOnce(ACTIVE)
    await mount()
    await click('Desativar e-mail')
    expect(writes()).toEqual([sent(ENDPOINT, 'DELETE')])
    expect(container.textContent).toContain('Confirmação pendente')
    expect(find('Ativar resumos por e-mail')).toBeUndefined()
  })

  it('opens account settings when a login email is missing', async () => {
    api.mockResolvedValueOnce({ ...OFF, emailMasked: null })
    await mount()
    expect(container.querySelector('a').getAttribute('href')).toBe('/settings/account')
    expect(find('Enviar código')).toBeUndefined()
    expect(writes()).toEqual([])
  })

  it('keeps a full, unexpected address out of the UI', async () => {
    api.mockResolvedValueOnce({ ...OFF, emailMasked: 'private@example.com' })
    await mount()
    expect(container.textContent).not.toContain('private@example.com')
    expect(container.querySelector('[role="alert"]').textContent).toContain('carregar')
    expect(find('Enviar código')).toBeUndefined()
  })

  it('explains server throttling and keeps confirmation available for an earlier code', async () => {
    await mount()
    api.mockRejectedValueOnce({ status: 429, data: { code: 'rate-limited' } })
    await click('Enviar código')
    expect(container.querySelector('[role="alert"]').textContent).toContain('Aguarde')
    expect(container.querySelector('input')).toBeDefined()
    expect(writes()).toHaveLength(1)
  })

  it('keeps the summary off and explains an invalid or expired code', async () => {
    await mount()
    typeCode()
    api.mockRejectedValueOnce({ status: 400, data: { code: 'buddy-progress-email-code-invalid' } })
    await click('Confirmar código')
    expect(container.querySelector('[role="alert"]').textContent).toContain('Código inválido ou expirado')
    expect(container.textContent).not.toContain(CODE)
    expect(find('Ativar resumos por e-mail')).toBeUndefined()
  })

  it('refreshes a changed login address and asks the new inbox to verify', async () => {
    api.mockResolvedValueOnce(ACTIVE)
    await mount()
    api.mockRejectedValueOnce({ status: 409, data: { code: 'buddy-progress-email-changed' } })
      .mockResolvedValueOnce({ ...OFF, emailMasked: 'b…@n…' })
    await click('Salvar frequência')
    expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])
    expect(container.textContent).toContain('b…@n…')
    expect(container.textContent).not.toContain(MASK)
    expect(find('Salvar frequência')).toBeUndefined()
    expect(find('Enviar código')).toBeDefined()
  })

  it('ignores an old inbox verification response after changing account', async () => {
    await mount()
    typeCode()
    let finish
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await click('Confirmar código')
    api.mockResolvedValueOnce({ ...OFF, emailMasked: 'c…@n…' })
    await act(async () => {
      useStore.setState({ user: { id: 'user-b' } })
      show('user-b')
    })
    await act(async () => finish(VERIFIED))
    expect(container.textContent).toContain('c…@n…')
    expect(container.textContent).not.toContain(MASK)
    expect(find('Ativar resumos por e-mail')).toBeUndefined()
    expect(writes()).toHaveLength(1)
  })

  it('reloads status on return to the same account without replaying the old opt-in', async () => {
    api.mockResolvedValueOnce(VERIFIED)
    await mount()
    let finish
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await click('Ativar resumos por e-mail')
    await act(async () => {
      useStore.setState({ user: null })
      useStore.setState({ user: { id: 'user-a' } })
    })
    await act(async () => finish(ACTIVE))
    expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])
    expect(writes()).toHaveLength(1)
    expect(container.textContent).toContain('Confirmação pendente')
    expect(find('Salvar frequência')).toBeUndefined()
  })
})
