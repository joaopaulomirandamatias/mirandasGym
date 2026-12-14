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
const VERIFICATION_ID = 'a'.repeat(64)
const OTHER_VERIFICATION_ID = 'b'.repeat(64)
const INVALID_CODE = { status: 400, data: { code: 'buddy-progress-email-code-invalid' } }
const OFF = { emailMasked: MASK, verified: false, cadence: 'off', timeZone: null }
const VERIFIED = { ...OFF, verified: true }
const ACTIVE = { ...VERIFIED, cadence: 'weekly', timeZone: 'America/Belem' }
const VERIFIED_WITH_TOTALS = { ...VERIFIED, includeTotals: false }
const ACTIVE_WITH_TOTALS = { ...ACTIVE, includeTotals: true }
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

const show = (userId, pt = true, monthlyAllowed) => root.render(<MemoryRouter>
  <BuddyProgressEmailSettings key={userId} userId={userId} pt={pt} monthlyAllowed={monthlyAllowed} />
</MemoryRouter>)
async function mount(pt = true, monthlyAllowed) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => show('user-a', pt, monthlyAllowed))
}

function find(text) {
  return [...container.querySelectorAll('button')].find(item => item.textContent.trim() === text)
}
const click = text => act(async () => { find(text).click() })
const writes = () => api.mock.calls.filter(([, options]) => options?.method)
const sent = (path, method, body) => [path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }]
const totals = () => container.querySelector('input[type="checkbox"]')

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
    expect(container.textContent).toContain('Código válido até')
    expect(find('Confirmar código').disabled).toBe(true)

    api.mockResolvedValueOnce(VERIFIED)
    typeCode(CODE)
    expect(container.querySelector('input').value).toBe(CODE)
    expect(container.textContent).not.toContain(CODE)
    await click('Confirmar código')
    expect(writes()).toHaveLength(2)
    expect(writes()[1]).toEqual(sent(ENDPOINT + '/verify/confirm', 'POST', { code: CODE }))
    expect(container.querySelector('input')).toBeNull()
    expect(totals()).toBeNull()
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

  it('restores the pending verification after reload and focuses the request button after cancellation', async () => {
    api.mockResolvedValueOnce({ ...OFF, expiresAt: Date.now() + 60000 })
    await mount()
    expect(api.mock.calls).toEqual([[ENDPOINT]])
    expect(container.textContent).toContain('Código válido até')
    expect(container.textContent).not.toContain('Código enviado')
    find('Cancelar verificação').focus()
    await click('Cancelar verificação')
    expect(writes()).toEqual([sent(ENDPOINT, 'DELETE')])
    expect(find('Cancelar verificação')).toBeUndefined()
    expect(document.activeElement).toBe(find('Enviar código'))
  })

  it('rechecks a lost request response without resending, claiming delivery, or clearing typed code', async () => {
    await mount()
    typeCode()
    api.mockRejectedValueOnce({ status: 503 })
    api.mockResolvedValueOnce({ ...OFF, expiresAt: Date.now() + 60000 })
    await click('Enviar código')
    expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])
    expect(writes()).toEqual([sent(ENDPOINT + '/verify/request', 'POST', {})])
    expect(container.querySelector('[role="alert"]').textContent).toContain('Não foi possível confirmar o envio')
    expect(container.textContent).not.toContain('Código enviado')
    expect(container.querySelector('input').value).toBe(CODE)
    expect(find('Cancelar verificação')).toBeTruthy()
    expect(find('Confirmar código').disabled).toBe(false)
  })

  it('deactivates notifications and clears proof', async () => {
    api.mockResolvedValueOnce(ACTIVE)
    await mount()
    await click('Desativar e-mail')
    expect(writes()).toEqual([sent(ENDPOINT, 'DELETE')])
    expect(container.textContent).toContain('Confirmação pendente')
    expect(find('Ativar resumos por e-mail')).toBeUndefined()
  })

  it('keeps weekly and totals on while monthly is paused and allows immediate turn-off', async () => {
    api.mockResolvedValueOnce({ ...ACTIVE_WITH_TOTALS, cadence: 'both' })
    await mount(true, false)
    expect(container.querySelector('[role="status"]').textContent).toContain('Semanal ativo · Mensal pausado no plano Grátis')
    expect([...container.querySelectorAll('option')].map(option => option.value)).toEqual(['weekly'])
    expect(totals().checked).toBe(true)
    expect(writes()).toEqual([])

    await act(async () => show('user-a', true, true))
    expect(container.querySelector('select').value).toBe('both')
    expect(container.querySelector('[role="status"]').textContent).toContain('Semanal e mensal')
    expect(writes()).toEqual([])

    await act(async () => show('user-a', true, false))
    await click('Desativar e-mail')
    expect(writes()).toEqual([sent(ENDPOINT, 'DELETE')])
    expect(container.textContent).toContain('Confirmação pendente')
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
    const pending = { ...OFF, verificationId: VERIFICATION_ID, expiresAt: Date.now() + 60000 }
    api.mockResolvedValueOnce(pending)
    await mount()
    typeCode()
    api.mockRejectedValueOnce(INVALID_CODE).mockResolvedValueOnce(pending)
    await click('Confirmar código')
    expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])
    expect(container.querySelector('[role="alert"]').textContent).toContain('Código inválido ou expirado')
    expect(container.textContent).not.toContain(CODE)
    expect(container.querySelector('input').value).toBe(CODE)
    expect(find('Ativar resumos por e-mail')).toBeUndefined()
  })

  it.each([new Error('connection interrupted'), { status: 503 }, INVALID_CODE])(
    'reads a completed confirmation for the same verification without enabling summaries (%o)', async failure => {
      api.mockResolvedValueOnce({ ...OFF, verificationId: VERIFICATION_ID, expiresAt: Date.now() + 60000 })
      await mount()
      typeCode()
      api.mockRejectedValueOnce(failure)
        .mockResolvedValueOnce({ ...VERIFIED_WITH_TOTALS, verificationId: VERIFICATION_ID })
      await click('Confirmar código')
      expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])
      expect(writes()).toEqual([sent(ENDPOINT + '/verify/confirm', 'POST', { code: CODE })])
      expect(container.querySelector('[role="alert"]')).toBeNull()
      expect(container.querySelector('input[autocomplete="one-time-code"]')).toBeNull()
      expect(totals().checked).toBe(false)
      expect(find('Ativar resumos por e-mail')).toBeDefined()
      expect(container.textContent).toContain('Envio desativado')
      expect(container.innerHTML).not.toContain(VERIFICATION_ID)
    },
  )

  it.each([
    { ...VERIFIED, verificationId: OTHER_VERIFICATION_ID },
    { ...VERIFIED, emailMasked: 'b…@n…', verificationId: VERIFICATION_ID },
    VERIFIED,
  ])('requires an explicit refresh before applying verified status without matching evidence (%o)', async verified => {
    api.mockResolvedValueOnce({ ...OFF, verificationId: VERIFICATION_ID, expiresAt: Date.now() + 60000 })
    await mount()
    typeCode()
    api.mockRejectedValueOnce(INVALID_CODE).mockResolvedValueOnce(verified)
    await click('Confirmar código')
    expect(find('Ativar resumos por e-mail')).toBeUndefined()
    expect(container.querySelector('input')).toBeNull()
    expect(find('Atualizar preferência')).toBeDefined()
    expect(writes()).toHaveLength(1)

    api.mockResolvedValueOnce(verified)
    await click('Atualizar preferência')
    expect(find('Ativar resumos por e-mail')).toBeDefined()
    expect(container.textContent).toContain(verified.emailMasked)
    expect(writes()).toHaveLength(1)
  })

  it('discards typed code when the refreshed state belongs to a replacement verification', async () => {
    const pending = { ...OFF, verificationId: VERIFICATION_ID, expiresAt: Date.now() + 60000 }
    api.mockResolvedValueOnce(pending)
    await mount()
    typeCode()
    api.mockRejectedValueOnce(INVALID_CODE)
      .mockResolvedValueOnce({ ...pending, verificationId: OTHER_VERIFICATION_ID })
    await click('Confirmar código')
    expect(container.querySelector('input').value).toBe('')
    expect(container.textContent).toContain('Confira o e-mail e confirme o endereço')
    expect(find('Ativar resumos por e-mail')).toBeUndefined()
  })

  it('ignores the confirmation recovery read after changing accounts', async () => {
    api.mockResolvedValueOnce({ ...OFF, verificationId: VERIFICATION_ID, expiresAt: Date.now() + 60000 })
    await mount()
    typeCode()
    let finishRead
    api.mockRejectedValueOnce({ status: 503 })
      .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
    await click('Confirmar código')
    expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])

    api.mockResolvedValueOnce({ ...OFF, emailMasked: 'c…@n…' })
    await act(async () => {
      useStore.setState({ user: { id: 'user-b' } })
      show('user-b')
    })
    await act(async () => finishRead({ ...VERIFIED, verificationId: VERIFICATION_ID }))
    expect(container.textContent).toContain('c…@n…')
    expect(container.textContent).not.toContain(MASK)
    expect(find('Ativar resumos por e-mail')).toBeUndefined()
    expect(writes()).toHaveLength(1)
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

  it('offers the totals only after verification and sends explicit consent on activation', async () => {
    api.mockResolvedValueOnce({ ...OFF, includeTotals: false })
    await mount()
    expect(totals()).toBeNull()

    api.mockResolvedValueOnce(VERIFIED_WITH_TOTALS)
    typeCode()
    await click('Confirmar código')
    const checkbox = totals()
    expect(checkbox.checked).toBe(false)
    expect(checkbox.closest('label').previousElementSibling.querySelector('select')).not.toBeNull()
    expect(document.getElementById(checkbox.getAttribute('aria-labelledby')).textContent).toBe('Incluir totais no e-mail')
    expect(document.getElementById(checkbox.getAttribute('aria-describedby')).textContent).toContain('dias ativos e o total de sessões')
    expect(writes()).toEqual([sent(ENDPOINT + '/verify/confirm', 'POST', { code: CODE })])

    chooseFrequency('both')
    act(() => checkbox.click())
    expect(writes()).toHaveLength(1)
    api.mockResolvedValueOnce({ ...ACTIVE_WITH_TOTALS, cadence: 'both' })
    await click('Ativar resumos por e-mail')
    expect(writes()[1]).toEqual(sent(ENDPOINT, 'PUT', { cadence: 'both', timeZone: 'America/Belem', includeTotals: true }))
    expect(totals().checked).toBe(true)
  })

  it('shows the saved preference and sends explicit false to revoke only the totals', async () => {
    api.mockResolvedValueOnce(ACTIVE_WITH_TOTALS)
    await mount(false)
    expect(totals().checked).toBe(true)
    expect(container.textContent).toContain('Include totals in the email')
    act(() => totals().click())
    api.mockResolvedValueOnce({ ...ACTIVE_WITH_TOTALS, includeTotals: false })
    await click('Save preferences')
    expect(writes()).toEqual([sent(ENDPOINT, 'PUT', { cadence: 'weekly', timeZone: 'America/Belem', includeTotals: false })])
    expect(totals().checked).toBe(false)
    expect(container.textContent).toContain('Weekly')
    expect(find('Turn off email')).toBeDefined()
  })

  it('requires a new choice after deleting verification and confirming the address again', async () => {
    api.mockResolvedValueOnce(ACTIVE_WITH_TOTALS)
    await mount()
    api.mockResolvedValueOnce({ ...OFF, includeTotals: false })
    await click('Desativar e-mail')
    expect(totals()).toBeNull()
    expect(writes()).toEqual([sent(ENDPOINT, 'DELETE')])

    // An opt-in belongs to an active preference, never to verification alone.
    api.mockResolvedValueOnce({ ...VERIFIED_WITH_TOTALS, includeTotals: true })
    typeCode()
    await click('Confirmar código')
    expect(totals().checked).toBe(false)
    api.mockResolvedValueOnce({ ...ACTIVE, includeTotals: false })
    await click('Ativar resumos por e-mail')
    expect(writes().at(-1)).toEqual(sent(ENDPOINT, 'PUT', { cadence: 'weekly', timeZone: 'America/Belem', includeTotals: false }))
  })

  it('drops a draft opt-in after an address change even when its new mask is identical', async () => {
    api.mockResolvedValueOnce(VERIFIED_WITH_TOTALS)
    await mount()
    act(() => totals().click())
    api.mockRejectedValueOnce({ status: 409, data: { code: 'buddy-progress-email-changed' } })
      .mockResolvedValueOnce({ ...OFF, includeTotals: false })
    await click('Ativar resumos por e-mail')
    expect(totals()).toBeNull()
    expect(container.textContent).toContain(MASK)
    expect(container.textContent).toContain('Confirmação pendente')

    api.mockResolvedValueOnce(VERIFIED_WITH_TOTALS)
    typeCode()
    await click('Confirmar código')
    expect(totals().checked).toBe(false)
  })

  it('reloads the totals on a server switch with the same account ID and drops an old response', async () => {
    const originalSync = useStore.getState().sync
    api.mockResolvedValueOnce(VERIFIED_WITH_TOTALS)
    await mount()
    act(() => totals().click())
    let finish
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await click('Ativar resumos por e-mail')
    expect(totals().disabled).toBe(true)

    api.mockResolvedValueOnce(VERIFIED_WITH_TOTALS)
    await act(async () => useStore.setState({ sync: { ...originalSync, server: 'https://example.test' } }))
    await act(async () => finish(ACTIVE_WITH_TOTALS))
    expect(api.mock.calls.at(-1)).toEqual([ENDPOINT])
    expect(totals().checked).toBe(false)
    expect(writes()).toHaveLength(1)
    await act(async () => useStore.setState({ sync: originalSync }))
  })

  it('resets a draft on sign-out and omits the option for a server that does not advertise a boolean', async () => {
    api.mockResolvedValueOnce(VERIFIED_WITH_TOTALS)
    await mount()
    act(() => totals().click())
    api.mockResolvedValueOnce({ ...VERIFIED, includeTotals: 'true' })
    await act(async () => {
      useStore.setState({ user: null })
      useStore.setState({ user: { id: 'user-a' } })
    })
    expect(totals()).toBeNull()
    await click('Ativar resumos por e-mail')
    expect(writes()).toEqual([sent(ENDPOINT, 'PUT', { cadence: 'weekly', timeZone: 'America/Belem' })])
  })
})
