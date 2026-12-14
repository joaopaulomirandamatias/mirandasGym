// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../lib/api.js'
import { currentPushTestDevice } from '../lib/push.js'
import { cancelNativeReminderLockTest, scheduleNativeReminderLockTest } from '../lib/reminder-lock-test.js'
import { useStore } from '../store/useStore.js'
import ReminderLockTest from './ReminderLockTest.jsx'

vi.mock('../lib/api.js', () => ({ api: vi.fn() }))
vi.mock('../lib/push.js', () => ({ currentPushTestDevice: vi.fn() }))
vi.mock('../lib/reminder-lock-test.js', () => ({
  scheduleNativeReminderLockTest: vi.fn(), cancelNativeReminderLockTest: vi.fn(),
}))
vi.mock('../store/useStore.js', async () => {
  const { create } = await import('zustand')
  return { useStore: create(() => ({})) }
})

const PATH = '/api/push/test-device/locked'
const DEVICE = { deviceId: 'push-device-fixture', endpoint: 'https://push.example/active-subscription' }
const LOOKUP = `${PATH}?deviceId=${DEVICE.deviceId}`
const DUE = Date.parse('2026-12-13T18:00:20Z')
const snapshot = state => ({ id: 'test-fixture', scheduledAt: DUE, state })
const mount = (root, props) => act(async () => root.render(<ReminderLockTest {...props} />))

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host, root, visibility
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(DUE - 20_000)
  vi.resetAllMocks()
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  visibility = 'visible'
  useStore.setState({ user: { id: 'owner' }, sync: { server: 'https://gym.test' }, config: { pushLockScreenTest: true }, tourSandbox: false })
  vi.mocked(currentPushTestDevice).mockResolvedValue(DEVICE)
  vi.mocked(api).mockImplementation(async url => url === LOOKUP ? { test: null } : snapshot('scheduled'))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const start = 'Testar com tela bloqueada'
const cancel = 'Cancelar teste'
const button = label => [...host.querySelectorAll('button')].find(node => node.textContent === label)
const click = label => act(async () => button(label).click())
const status = () => host.querySelector('[role="status"]')?.textContent || ''
const alert = () => host.querySelector('[role="alert"]')?.textContent || ''
const posts = () => vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
const foreground = () => act(async () => window.dispatchEvent(new Event('focus')))
const changeVisibility = status => act(async () => {
  visibility = status
  document.dispatchEvent(new Event('visibilitychange'))
})

describe('teste de lembrete no navegador', () => {
  it('exige sessão, permissão do servidor e inscrição atual sem criar uma nova', async () => {
    useStore.setState({ user: null })
    await mount(root)
    expect(button(start)).toBeUndefined()
    await act(async () => useStore.setState({ user: { id: 'owner' }, config: {} }))
    await mount(root)
    expect(button(start)).toBeUndefined()
    expect(currentPushTestDevice).not.toHaveBeenCalled()

    vi.mocked(currentPushTestDevice).mockResolvedValue(null)
    await act(async () => useStore.setState({ config: { pushLockScreenTest: true } }))
    expect(button(start)).toBeUndefined()
    expect(api).not.toHaveBeenCalled()
    vi.mocked(currentPushTestDevice).mockResolvedValue(DEVICE)
    await foreground()
    expect(button(start).getAttribute('type')).toBe('button')
    expect(button(start).tabIndex).toBe(0)
    expect(button(start).style.minHeight).toBe('44px')
    expect(button(start).style.maxWidth).toBe('100%')
    expect(document.getElementById(button(start).getAttribute('aria-describedby'))?.textContent).toContain('20 segundos')
  })

  it('agenda para o endpoint atual, consulta só com a tela visível e confirma o aceite ao voltar', async () => {
    await mount(root)
    await act(async () => { button(start).click(); button(start).click() })
    expect(posts()).toEqual([[PATH, expect.objectContaining({ method: 'POST', body: JSON.stringify(DEVICE) })]])
    expect(status()).toMatch(/agendado.*bloqueie/i)
    expect(button(start).disabled).toBe(true)

    await act(async () => vi.advanceTimersByTimeAsync(4000))
    expect(api).toHaveBeenCalledTimes(3)
    await changeVisibility('hidden')
    await act(async () => vi.advanceTimersByTimeAsync(25_000))
    expect(api).toHaveBeenCalledTimes(3)
    vi.mocked(api).mockResolvedValue(snapshot('accepted'))
    await changeVisibility('visible')
    await foreground()
    expect(api).toHaveBeenCalledTimes(4)
    expect(api).toHaveBeenLastCalledWith(`${PATH}?id=test-fixture`, expect.objectContaining({ cache: 'no-store' }))
    expect(status()).toMatch(/serviço.*aceitou.*confira/i)
    expect(status()).not.toMatch(/notificação foi entregue/i)
    expect(button(cancel)).toBeUndefined()
    await act(async () => vi.advanceTimersByTimeAsync(40_000))
    expect(api).toHaveBeenCalledTimes(4)
  })

  it('recupera e cancela o teste em uma montagem nova ao voltar à tela, sem agendar outro', async () => {
    await mount(root)
    await click(start)
    await changeVisibility('hidden')
    act(() => root.unmount())
    root = createRoot(host)
    await mount(root)
    expect(api).toHaveBeenCalledTimes(2)

    vi.mocked(api).mockResolvedValueOnce({ test: snapshot('scheduled') })
    await changeVisibility('visible')
    await foreground()
    expect(api).toHaveBeenCalledTimes(3)
    expect(api).toHaveBeenLastCalledWith(LOOKUP, expect.objectContaining({ cache: 'no-store' }))
    expect(status()).toMatch(/agendado.*bloqueie/i)

    vi.mocked(api).mockResolvedValueOnce(snapshot('cancelled'))
    await click(cancel)
    expect(api).toHaveBeenLastCalledWith(`${PATH}?id=test-fixture`, expect.objectContaining({ method: 'DELETE' }))
    expect(posts()).toHaveLength(1)
    expect(status()).toContain('cancelado')
  })

  it('mostra o aceite em uma abertura nova sem inferir que o aviso apareceu', async () => {
    vi.mocked(api).mockResolvedValueOnce({ test: snapshot('accepted') })
    await mount(root)
    await act(async () => vi.advanceTimersByTimeAsync(40_000))
    expect(api).toHaveBeenCalledExactlyOnceWith(LOOKUP, expect.objectContaining({ cache: 'no-store' }))
    expect(status()).toMatch(/serviço.*aceitou.*confira/i)
    expect(button(cancel)).toBeUndefined()
  })

  it('deixa agendar quando a API ainda não oferece retomada', async () => {
    vi.mocked(api).mockRejectedValueOnce({ status: 404 })
    await mount(root)
    expect(alert()).toBe('')
    await click(start)
    expect(posts()).toHaveLength(1)
    expect(status()).toMatch(/agendado/i)
  })

  it('tenta recuperar em novo foco após uma falha temporária, sem enviar', async () => {
    vi.mocked(api).mockRejectedValueOnce({ status: 503 })
    await mount(root)
    expect(alert()).toMatch(/não foi possível atualizar/i)
    await foreground()
    expect(api).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    vi.mocked(api).mockResolvedValueOnce({ test: snapshot('accepted') })
    await foreground()
    expect(api).toHaveBeenCalledTimes(2)
    expect(posts()).toHaveLength(0)
    expect(alert()).toBe('')
    expect(status()).toMatch(/serviço.*aceitou/i)
  })

  it('cancela explicitamente e ignora uma resposta atrasada da consulta anterior', async () => {
    let resolvePoll
    const poll = new Promise(resolve => { resolvePoll = resolve })
    await mount(root)
    await click(start)
    vi.mocked(api).mockReturnValueOnce(poll)
    await foreground()
    vi.mocked(api).mockResolvedValueOnce(snapshot('cancelled'))
    await click(cancel)
    expect(api).toHaveBeenLastCalledWith(`${PATH}?id=test-fixture`, expect.objectContaining({ method: 'DELETE' }))
    expect(status()).toContain('cancelado')
    await act(async () => resolvePoll(snapshot('accepted')))
    expect(status()).toContain('cancelado')
  })

  it('mostra um envio já iniciado se o cancelamento perdeu a janela', async () => {
    await mount(root)
    await click(start)
    vi.mocked(api).mockResolvedValueOnce(snapshot('sending'))
    await click(cancel)
    expect(status()).toMatch(/tentando enviar/i)
    expect(button(cancel)).toBeUndefined()
    expect(button(start).disabled).toBe(true)
  })

  it('deixa reagendar depois de expirar e orienta reativar uma inscrição recusada', async () => {
    await mount(root)
    await click(start)
    vi.mocked(api).mockRejectedValueOnce({ status: 404 })
    await foreground()
    expect(alert()).toMatch(/expirou/i)
    expect(button(start).disabled).toBe(false)
    vi.mocked(api).mockRejectedValueOnce({ status: 409, data: { code: 'push-test-subscription' } })
    await click(start)
    expect(alert()).toMatch(/reative as notificações/i)
  })

  it.each([{ user: { id: 'another' } }, { sync: { server: 'https://other.example' } }])(
    'não envia o endpoint lido por um escopo anterior (%j)', async next => {
      let resolveDevice
      await mount(root)
      vi.mocked(currentPushTestDevice).mockReturnValueOnce(new Promise(resolve => { resolveDevice = resolve }))
      await click(start)
      await act(async () => useStore.setState(next))
      await act(async () => resolveDevice(DEVICE))
      expect(posts()).toHaveLength(0)
      expect(status()).toBe('')
    },
  )

  it.each([{ user: { id: 'another' } }, { sync: { server: 'https://other.example' } }])(
    'ignora a retomada anterior quando a conta ou o servidor muda (%j)', async next => {
      let finishLookup
      vi.mocked(api).mockReturnValueOnce(new Promise(resolve => { finishLookup = resolve }))
      await mount(root)
      await foreground()
      expect(api).toHaveBeenCalledTimes(1)
      expect(button(start).disabled).toBe(true)

      await act(async () => useStore.setState(next))
      await act(async () => finishLookup({ test: snapshot('scheduled') }))
      expect(api).toHaveBeenCalledTimes(2)
      expect(posts()).toHaveLength(0)
      expect(status()).toBe('')
      expect(button(cancel)).toBeUndefined()
      expect(button(start).disabled).toBe(false)
    },
  )
})

describe('teste de lembrete local no app', () => {
  it('agenda e cancela pelo aparelho sem chamar a API, informa possível atraso e não confirma entrega', async () => {
    useStore.setState({ config: {} })
    vi.mocked(scheduleNativeReminderLockTest).mockResolvedValue({ scheduledAt: DUE, exact: false })
    await mount(root, { native: true })
    await click(start)
    expect(scheduleNativeReminderLockTest).toHaveBeenCalledOnce()
    expect(status()).toMatch(/aparelho agendou.*pode levar mais tempo/i)
    await click(cancel)
    expect(cancelNativeReminderLockTest).toHaveBeenCalledOnce()
    expect(status()).toMatch(/pedido de cancelamento/i)
    expect(api).not.toHaveBeenCalled()
    expect(currentPushTestDevice).not.toHaveBeenCalled()
  })

  it('explica quando a permissão visual não foi concedida', async () => {
    vi.mocked(scheduleNativeReminderLockTest).mockRejectedValue({ code: 'lock-test-permission' })
    await mount(root, { native: true })
    await click(start)
    expect(alert()).toMatch(/permita notificações.*ajustes/i)
    expect(button(cancel)).toBeUndefined()
  })
})
