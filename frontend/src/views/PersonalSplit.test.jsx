// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PersonalSplit from './PersonalSplit.jsx'
import { api } from '../lib/api.js'
import { confirmSheet } from '../sheets.jsx'

vi.mock('../lib/api.js', () => ({ api: vi.fn() }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn() }))

const endpoint = '/api/billing/personal-split'
const statementEndpoint = endpoint + '/statement'
const offer = { id: 'mensal', label: 'Treino mensal', trainerName: 'Regina', amountCents: 12550, canStartCheckout: true }
const order = { id: 'personal_split_test', offerId: offer.id, label: offer.label, trainerName: offer.trainerName,
  amountCents: offer.amountCents, status: 'ready', canCancel: true, checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show?id=fixture' }
const billing = (extra = {}) => ({ mode: 'sandbox', offers: [], orders: [], canViewStatement: false, ...extra })
const received = { orderId: order.id, label: offer.label, learnerName: 'Larissa', paymentId: 'pay_fixture',
  dueDate: '2027-02-20', status: 'RECEIVED', splitStatus: 'DONE', grossCents: 12550, feesCents: 450, netCents: 12100,
  expectedTrainerCents: 6050, expectedIssuerCents: 6050, reportedSplitCents: 6050, customerRefundedCents: 0,
  trainerRefundedCents: 0, trainerNetCents: 6050, issuerNetCents: 6050, issues: [] }
const statement = (...entries) => ({ mode: 'sandbox', entries })
let host, root

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  api.mockReset()
  confirmSheet.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function render(account = 'first', location = '/personal-split?success=true') {
  return act(async () => root.render(<MemoryRouter initialEntries={[location]}><PersonalSplit key={account} /></MemoryRouter>))
}
const button = name => [...host.querySelectorAll('button')].find(item => item.textContent.trim() === name)
const checkout = () => [...host.querySelectorAll('a')].find(item => item.textContent === 'Abrir checkout no Asaas Sandbox')
const click = item => act(async () => item.click())
const normalized = () => host.textContent.replaceAll('\u00a0', ' ')

it('starts a checkout from the chosen offer and waits for server confirmation after a browser return', async () => {
  api.mockResolvedValueOnce(billing({ offers: [offer] }))
    .mockResolvedValueOnce(billing({ offers: [{ ...offer, canStartCheckout: false }], orders: [order] }))
    .mockResolvedValueOnce(billing({ orders: [{ ...order, status: 'active' }] }))
  await render()
  expect(api.mock.calls.map(([url]) => url)).toEqual([endpoint])
  expect(normalized()).toContain('R$ 125,50 por mês')
  expect(normalized()).not.toContain('Assinatura ativa')
  await click(button('Criar checkout de teste'))
  expect(api.mock.calls[1][0]).toBe(endpoint + '/checkout')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ offerId: offer.id })
  expect(checkout()?.href).toBe(order.checkoutUrl)
  expect(button('Criar checkout de teste')).toBeUndefined()
  await click(button('Atualizar assinaturas'))
  expect(checkout()).toBeUndefined()
  expect(normalized()).toContain('Assinatura ativa')
  expect(api.mock.calls.map(([url]) => url)).not.toContain(statementEndpoint)
})

it('only links to the real Sandbox and confirms cancellation with the current order ID', async () => {
  api.mockResolvedValueOnce(billing({ orders: [{ ...order, checkoutUrl: 'https://sandbox.asaas.com.example.org/checkout' }] }))
    .mockResolvedValueOnce(billing({ orders: [{ ...order, status: 'cancelled', canCancel: false }] }))
  await render()
  expect(checkout()).toBeUndefined()
  await click(button('Cancelar checkout'))
  expect(api).toHaveBeenCalledTimes(1)
  expect(confirmSheet.mock.calls[0][0].confirmText).toBe('Cancelar checkout')
  await act(async () => confirmSheet.mock.calls[0][0].onConfirm())
  expect(api.mock.calls[1][0]).toBe(endpoint + '/cancel')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ orderId: order.id })
  expect(normalized()).toContain('Pedido cancelado')
  expect(button('Cancelar checkout')).toBeUndefined()
})

it('keeps renewal cancellation available when the learner has no eligible offers', async () => {
  api.mockResolvedValueOnce(billing({ orders: [{ ...order, status: 'active', checkoutUrl: undefined }] }))
    .mockResolvedValueOnce(billing({ orders: [{ ...order, status: 'cancelled', canCancel: false }] }))
  await render()
  expect(normalized()).toContain('Novas contratações estão indisponíveis para esta conta.')
  expect(button('Criar checkout de teste')).toBeUndefined()
  expect(checkout()).toBeUndefined()
  await click(button('Cancelar renovação'))
  await act(async () => confirmSheet.mock.calls[0][0].onConfirm())
  expect(api.mock.calls[1][0]).toBe(endpoint + '/cancel')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ orderId: order.id })
  expect(normalized()).toContain('Pedido cancelado')
})

it('shows money in reais and keeps collected, transferred, refunded and provisional amounts distinct', async () => {
  const pending = { ...received, learnerName: 'Mauro', paymentId: 'pay_pending', status: 'CONFIRMED', splitStatus: 'AWAITING_CREDIT',
    reportedSplitCents: null, trainerNetCents: null, issuerNetCents: null, issues: ['verification-pending'] }
  const refunded = { ...received, learnerName: 'Ana', paymentId: 'pay_refunded', status: 'REFUNDED', splitStatus: 'REFUNDED',
    customerRefundedCents: 12550, trainerRefundedCents: 6050, trainerNetCents: 0, issuerNetCents: -450 }
  api.mockResolvedValueOnce(billing({ canViewStatement: true })).mockResolvedValueOnce(statement(received, refunded, pending))
  await render()
  expect(api.mock.calls.map(([url]) => url)).toEqual([endpoint, statementEndpoint])
  const entry = name => [...host.querySelectorAll('article')].find(el => el.querySelector('h3')?.textContent === name)
  const values = name => Object.fromEntries([...entry(name).querySelectorAll('dt')].map(dt =>
    [dt.textContent, dt.nextElementSibling.textContent.replaceAll('\u00a0', ' ')]))
  expect(values('Larissa')).toMatchObject({ Cobrança: 'Pagamento recebido', Repasse: 'Liquidado',
    'Valor bruto': 'R$ 125,50', 'Taxas do Asaas': 'R$ 4,50', 'Líquido do personal': 'R$ 60,50' })
  expect(values('Ana')).toMatchObject({ Repasse: 'Estornado', 'Estornado ao aluno': 'R$ 125,50',
    'Repasse estornado': 'R$ 60,50', 'Líquido do personal': 'R$ 0,00', 'Líquido da conta emissora': '-R$ 4,50' })
  expect(values('Mauro')).toMatchObject({ 'Repasse previsto': 'R$ 60,50',
    'Líquido do personal': 'Em conciliação', 'Líquido da conta emissora': 'Em conciliação' })
  expect(entry('Mauro').querySelector('time').dateTime).toBe('2027-02-20')
})

it('updates the statement independently and discards its rows when access is revoked', async () => {
  api.mockResolvedValueOnce(billing({ offers: [offer], canViewStatement: true }))
    .mockResolvedValueOnce(statement(received)).mockRejectedValueOnce({ status: 404 })
    .mockResolvedValueOnce(statement())
  await render()
  expect(normalized()).toContain('Larissa')
  await click(button('Atualizar extrato'))
  expect(normalized()).not.toContain('Larissa')
  expect(normalized()).toContain('Esta conta não tem acesso ao extrato.')
  expect(button('Criar checkout de teste')).toBeDefined()
  await click(button('Atualizar extrato'))
  expect(normalized()).toContain('Nenhuma cobrança foi conciliada ainda.')
  expect(api.mock.calls.filter(([url]) => url === endpoint)).toHaveLength(1)
})

it('aborts an old statement when switching accounts and ignores its late response', async () => {
  const held = Promise.withResolvers()
  api.mockResolvedValueOnce(billing({ canViewStatement: true })).mockReturnValueOnce(held.promise)
    .mockResolvedValueOnce(billing({ offers: [offer] }))
  await render()
  const previous = api.mock.calls[1][1].signal
  expect(normalized()).toContain('Consultando extrato')
  await render('second')
  expect(previous.aborted).toBe(true)
  await act(async () => held.resolve(statement(received)))
  expect(normalized()).not.toContain('Larissa')
  expect(normalized()).not.toContain('Extrato de repasses')
  expect(normalized()).toContain(offer.label)
})
