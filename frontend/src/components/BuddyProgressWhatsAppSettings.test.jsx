// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BuddyProgressWhatsAppSettings from './BuddyProgressWhatsAppSettings.jsx'
import { useStore } from '../store/useStore.js'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../lib/api.js', async importOriginal => ({ ...await importOriginal(), api }))
vi.mock('../lib/format.js', async importOriginal => ({ ...await importOriginal(), localTZ: () => 'America/Belem' }))

const ENDPOINT = '/api/buddy/progress/whatsapp'
const CODE = 'abcdefghijklmnopqrstuv'
const URL = `https://wa.me/12025550100?text=BUDBOOST%20${CODE}`
const OFF = { cadence: 'off', timeZone: null, verified: false, phoneMasked: null, verificationPending: false }
const VERIFYING = { ...OFF, verificationPending: true }
const VERIFIED = { ...OFF, verified: true, phoneMasked: '•••• 0118' }
const ACTIVE = { ...VERIFIED, cadence: 'both', timeZone: 'America/Belem' }
const PHONE = '+12025550118'
const SERVER = 'https://budboost.example'
const writes = () => api.mock.calls.filter(([, options]) => options?.method)
const post = [ENDPOINT + '/verify/request', { method: 'POST', body: JSON.stringify({ phone: PHONE }) }]
const challenge = (url = URL, expiresAt = Date.now() + 60000) => ({ ...VERIFYING, challenge: { url, expiresAt } })

let root, host, previousSync
globalThis.IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => {
  api.mockReset()
  api.mockResolvedValue(OFF)
  previousSync = useStore.getState().sync
  useStore.setState({ user: { id: 'owner-a' }, sync: { ...previousSync, server: SERVER } })
})

afterEach(() => {
  if (root) act(() => root.unmount())
  host?.remove()
  root = host = null
  useStore.setState({ user: null, sync: previousSync })
  vi.useRealTimers()
})

const show = (userId, monthlyAllowed) => root.render(
  <BuddyProgressWhatsAppSettings key={userId} userId={userId} pt monthlyAllowed={monthlyAllowed} />
)
async function mount(monthlyAllowed) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => show('owner-a', monthlyAllowed))
}

const button = text => [...host.querySelectorAll('button')].find(item => item.textContent.trim() === text)
const click = text => act(async () => button(text).click())
const link = () => host.querySelector('a[href]')
const problem = () => host.querySelector('[role="alert"]')?.textContent

function enterPhone(value = PHONE) {
  act(() => {
    const input = host.querySelector('input[type="tel"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('Buddy WhatsApp summary preferences', () => {
  it('offers confirmation and removal for a suspended link with the pilot open', async () => {
    api.mockResolvedValueOnce({ ...OFF, reverificationRequired: true })
    await mount()
    expect(host.textContent).toContain('Confirme seu número na conversa atual do BudBoost')
    expect(host.querySelector('input[type="tel"]').value).toBe('')
    expect(button('Gerar link de verificação')).toBeDefined()
    expect(button('Ativar avisos no WhatsApp')).toBeUndefined()
    expect(link()).toBeNull()
    await click('Remover vínculo anterior')
    expect(writes()).toEqual([[ENDPOINT, { method: 'DELETE' }]])
    expect(button('Remover vínculo anterior')).toBeUndefined()
    expect(button('Gerar link de verificação')).toBeDefined()
  })

  it('creates a link after a valid phone request and separates verification from activation', async () => {
    await mount()
    expect(api.mock.calls).toEqual([[ENDPOINT]])
    expect(button('Remover vínculo anterior')).toBeUndefined()
    expect(button('Gerar link de verificação').disabled).toBe(true)
    enterPhone('0012025550118')
    expect(button('Gerar link de verificação').disabled).toBe(true)
    enterPhone('+1 (202) 555-0118')
    api.mockResolvedValueOnce(challenge())
    await click('Gerar link de verificação')
    expect(writes()).toEqual([post])
    expect(host.querySelector('input')).toBeNull()
    expect(host.textContent).not.toContain(CODE)
    expect(link().href).toBe(URL)
    expect(link().target).toBe('_blank')
    expect(link().rel).toBe('noopener noreferrer')
    expect(button('Ativar avisos no WhatsApp')).toBeUndefined()

    api.mockResolvedValueOnce(VERIFYING)
    await click('Atualizar confirmação')
    expect(host.textContent).toContain('A confirmação ainda não chegou')
    expect(writes()).toHaveLength(1)
    api.mockResolvedValueOnce(VERIFIED)
    await click('Atualizar confirmação')
    expect(writes()).toHaveLength(1)
    expect(link()).toBeNull()
    expect(host.textContent).toContain('•••• 0118 · Envio desativado')
    expect(host.textContent).not.toContain(PHONE)

    act(() => {
      const select = host.querySelector('select')
      select.value = 'both'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    api.mockResolvedValueOnce(ACTIVE)
    await click('Ativar avisos no WhatsApp')
    expect(writes()[1]).toEqual([ENDPOINT, { method: 'PUT', body: JSON.stringify({ cadence: 'both', timeZone: 'America/Belem' }) }])
    expect(host.textContent).toContain('•••• 0118 · Semanal e mensal')
    expect(host.textContent).toContain('SAIR')
  })

  it.each([
    URL.replace('https:', 'http:'), URL.replace('wa.me', 'wa.me.example.org'),
    URL.replace('wa.me', 'wa.me@other.example'), URL.replace('wa.me', 'visitor@wa.me'),
    URL.replace('/12025550100', '/+12025550100'), URL.replace('BUDBOOST', 'OTHER'),
    URL + '&destination=other', URL + '#redirect',
  ])('keeps unexpected links out of the UI', async url => {
    await mount()
    enterPhone()
    api.mockResolvedValueOnce(challenge(url))
    await click('Gerar link de verificação')
    expect(link()).toBeNull()
    expect(host.querySelector('input').value).toBe('')
    expect(problem()).toContain('Não foi possível gerar o link')
    expect(button('Cancelar verificação')).toBeDefined()
  })

  it('drops the expired link and lets the user resume or start over', async () => {
    vi.useFakeTimers()
    await mount()
    enterPhone()
    api.mockResolvedValueOnce(challenge(URL, Date.now() + 2000))
    await click('Gerar link de verificação')
    expect(link()).not.toBeNull()
    act(() => vi.advanceTimersByTime(2001))
    expect(link()).toBeNull()
    expect(problem()).toContain('O link expirou')
    expect(button('Gerar novo link').disabled).toBe(true)
    expect(button('Atualizar confirmação')).toBeDefined()
  })

  it('loads a pending verification without a local link and cancels it explicitly', async () => {
    api.mockResolvedValueOnce(VERIFYING)
    await mount()
    expect(api.mock.calls).toEqual([[ENDPOINT]])
    expect(link()).toBeNull()
    expect(button('Atualizar confirmação')).toBeDefined()
    await click('Cancelar verificação')
    expect(writes()).toEqual([[ENDPOINT, { method: 'DELETE' }]])
    expect(button('Atualizar confirmação')).toBeUndefined()
  })

  it('unlinks an active number and never displays a full number supplied as status', async () => {
    api.mockResolvedValueOnce(ACTIVE)
    await mount()
    await click('Desativar e desvincular')
    expect(writes()).toEqual([[ENDPOINT, { method: 'DELETE' }]])
    expect(host.textContent).not.toContain('•••• 0118')
    expect(button('Gerar link de verificação')).toBeDefined()

    api.mockResolvedValueOnce({ ...ACTIVE, phoneMasked: PHONE })
    await act(async () => {
      useStore.setState({ user: { id: 'owner-b' } })
      show('owner-b')
    })
    expect(host.textContent).not.toContain(PHONE)
    expect(problem()).toContain('Não foi possível carregar')
  })

  it('preserves the paused monthly preference for a returning plan until a deliberate weekly save', async () => {
    api.mockResolvedValueOnce({ ...ACTIVE, cadence: 'monthly' })
    await mount(false)
    expect(host.querySelector('[role="status"]').textContent).toContain('Mensal pausado no plano Grátis')
    expect([...host.querySelectorAll('option')].map(option => option.value)).toEqual(['weekly'])
    expect(button('Desativar e desvincular')).toBeDefined()
    expect(writes()).toEqual([])

    await act(async () => show('owner-a', true))
    expect(host.querySelector('select').value).toBe('monthly')
    expect([...host.querySelectorAll('option')].map(option => option.value)).toEqual(['weekly', 'monthly', 'both'])
    expect(writes()).toEqual([])

    await act(async () => show('owner-a', false))
    const weekly = { cadence: 'weekly', timeZone: 'America/Belem' }
    api.mockResolvedValueOnce({ ...ACTIVE, ...weekly })
    await click('Salvar frequência')
    expect(writes()).toEqual([[ENDPOINT, { method: 'PUT', body: JSON.stringify(weekly) }]])
    await act(async () => show('owner-a', true))
    expect(host.querySelector('select').value).toBe('weekly')
    expect(host.querySelector('[role="status"]').textContent).toContain('Semanal')
  })

  it('suppresses an old verification response after changing account', async () => {
    await mount()
    enterPhone()
    let complete
    api.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    await click('Gerar link de verificação')
    await act(async () => {
      useStore.setState({ user: { id: 'owner-b' } })
      show('owner-b')
    })
    await act(async () => complete(challenge()))
    expect(link()).toBeNull()
    expect(host.querySelector('input').value).toBe('')
    expect(writes()).toEqual([post])
  })

  it('invalidates an old verification when switching servers with the same user ID', async () => {
    await mount()
    enterPhone()
    let complete
    api.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    await click('Gerar link de verificação')
    await act(async () => useStore.setState({ sync: { ...previousSync, server: 'https://another.example' } }))
    await act(async () => complete(challenge()))
    expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])
    expect(link()).toBeNull()
    expect(host.querySelector('input').value).toBe('')
    expect(writes()).toEqual([post])
  })

  it('explains throttling and refreshes status after concurrent verification', async () => {
    await mount()
    enterPhone()
    api.mockRejectedValueOnce({ status: 429 })
    await click('Gerar link de verificação')
    expect(problem()).toContain('Aguarde')
    api.mockRejectedValueOnce({ status: 409, data: { code: 'buddy-progress-whatsapp-already-verified' } })
      .mockResolvedValueOnce(VERIFIED)
    await click('Gerar link de verificação')
    expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])
    expect(host.textContent).toContain('•••• 0118 · Envio desativado')
    expect(link()).toBeNull()
    expect(writes()).toEqual([post, post])
  })
})
