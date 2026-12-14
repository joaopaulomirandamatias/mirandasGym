// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const push = vi.hoisted(() => ({ currentPushTestDevice: vi.fn() }))
vi.mock('../lib/push.js', () => push)
vi.mock('../lib/format.js', async importOriginal => ({ ...await importOriginal(), localTZ: () => 'America/Belem' }))
vi.mock('../store/useStore.js', async () => {
  const { create } = await import('zustand')
  const useStore = create((set, get) => ({
    S: {},
    update: mut => {
      const S = structuredClone(get().S)
      mut(S)
      set({ S })
    },
  }))
  return { useStore }
})

import { useStore } from '../store/useStore.js'
import ReminderPolicy, { ReminderDestination } from './ReminderPolicy.jsx'
import { bindUI } from './ui.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const channels = { reminder: { on: true, time: '08:30' }, checkinReminder: { on: true, time: '09:00' }, spokenCues: true }
const profile = () => useStore.getState().S
const policy = () => profile().reminderPolicy
let host, root, sheet, sheetRoot, openPicker

const render = () => act(async () => root.render(<ReminderPolicy />))
const click = element => act(async () => element.click())
const button = text => [...host.querySelectorAll('button')].find(el => el.textContent.trim() === text)
const frequency = title => [...host.querySelectorAll('button.lrow')].find(el => el.querySelector('.lrow-t')?.textContent === title)
const choice = text => [...host.querySelectorAll('form label')].find(el => el.textContent.trim() === text)?.querySelector('input')
const byLabel = label => host.querySelector(`[aria-label="${label}"]`)
const changeTime = (input, value) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date(2026, 11, 5, 23, 50))
  useStore.setState({ user: { id: 'account' }, sync: { server: 'https://one.test' }, S: structuredClone(channels) })
  push.currentPushTestDevice.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  sheet = document.createElement('div')
  document.body.append(sheet)
  sheetRoot = createRoot(sheet)
  bindUI({ getState: () => ({ openSheet: renderSheet => { openPicker = renderSheet } }) })
})

describe('confirmação do navegador preferido', () => {
  const deviceId = 'pwa-browser'
  const device = { deviceId, endpoint: 'https://push.example/pwa' }
  const chooseButton = () => button('Receber só neste navegador')
  const display = (verifyBrowser, subscribed = true) => act(async () => root.render(
    <ReminderDestination browserId={deviceId} subscribed={subscribed} verifyBrowser={verifyBrowser} />,
  ))
  const setPolicy = reminderPolicy => act(async () => useStore.setState({ S: { ...channels, reminderPolicy } }))
  const deferred = () => {
    let resolve
    const verifyBrowser = vi.fn(() => new Promise(done => { resolve = done }))
    return { verifyBrowser, finish: () => act(async () => resolve(device)) }
  }

  beforeEach(() => { push.currentPushTestDevice.mockResolvedValue(device) })

  it('conserva o destino sincronizado enquanto aguarda a verificação de uma escolha antiga', async () => {
    await setPolicy({ preferredBrowserId: 'old-browser' })
    const { verifyBrowser, finish } = deferred()
    await display(verifyBrowser)
    await click(chooseButton())
    expect(button('Verificando…').getAttribute('aria-busy')).toBe('true')
    const synchronized = { preferredBrowserId: 'newest-browser', pauseUntil: Date.now() + 60_000 }
    await setPolicy(synchronized)
    await finish()
    expect(policy()).toEqual(synchronized)
    expect(verifyBrowser.mock.calls[0][0]()).toBe(false)
    expect(push.currentPushTestDevice).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]').textContent).toContain('O destino dos lembretes mudou.')
    expect(chooseButton().disabled).toBe(false)
  })

  it('não escolhe o navegador quando suas notificações foram desligadas durante a verificação', async () => {
    const initial = { workoutDays: [1, 2] }
    await setPolicy(initial)
    const { verifyBrowser, finish } = deferred()
    await display(verifyBrowser)
    await click(chooseButton())
    await display(verifyBrowser, false)
    await finish()
    expect(policy()).toEqual(initial)
    expect(push.currentPushTestDevice).not.toHaveBeenCalled()
    await display(verifyBrowser)
    expect(chooseButton().disabled).toBe(false)
  })

  it('confirma a escolha atual e conserva uma pausa sincronizada durante a verificação', async () => {
    const { verifyBrowser, finish } = deferred()
    await display(verifyBrowser)
    await click(chooseButton())
    const pauseUntil = Date.now() + 60_000
    await setPolicy({ pauseUntil })
    await finish()
    expect(policy()).toEqual({ preferredBrowserId: deviceId, pauseUntil })
    expect(host.textContent).toContain('Este navegador é o destino escolhido.')
  })

  it('descarta uma inscrição renovada durante a verificação e permite confirmar a nova', async () => {
    const renewed = { ...device, endpoint: 'https://push.example/renewed' }
    const verifyBrowser = vi.fn().mockResolvedValueOnce(device).mockResolvedValueOnce(renewed)
    push.currentPushTestDevice.mockResolvedValue(renewed)
    await display(verifyBrowser)
    await click(chooseButton())
    expect(policy()).toBeUndefined()
    expect(host.querySelector('[role="alert"]').textContent).toContain('A inscrição deste navegador mudou.')
    expect(chooseButton().disabled).toBe(false)
    await click(chooseButton())
    expect(policy()).toEqual({ preferredBrowserId: deviceId })
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('descarta a verificação se a mesma conta trocar e voltar ao servidor', async () => {
    const { verifyBrowser, finish } = deferred()
    await display(verifyBrowser)
    await click(chooseButton())
    await act(async () => {
      useStore.setState({ sync: { server: 'https://two.test' } })
      useStore.setState({ sync: { server: 'https://one.test' } })
    })
    expect(verifyBrowser.mock.calls[0][0]()).toBe(false)
    await finish()
    expect(policy()).toBeUndefined()
    expect(chooseButton().disabled).toBe(false)
  })

  it('descarta uma confirmação tardia depois que a tela foi fechada', async () => {
    const { verifyBrowser, finish } = deferred()
    await display(verifyBrowser)
    await click(chooseButton())
    await act(async () => root.render(null))
    await finish()
    expect(policy()).toBeUndefined()
    expect(verifyBrowser.mock.calls[0][0]()).toBe(false)
  })
})

afterEach(() => {
  act(() => { root.unmount(); sheetRoot.unmount() })
  host.remove()
  sheet.remove()
  bindUI(null)
  vi.useRealTimers()
})

describe('preferências de lembretes', () => {
  it('permite escolher dias para cada tipo sem alterar as outras preferências', async () => {
    const saved = { preferredBrowserId: 'workout-browser', pauseUntil: null }
    useStore.setState({ S: { ...channels, reminderPolicy: saved } })
    await render()
    const workout = 'Frequência do lembrete de treino'
    const nudge = 'Frequência do incentivo'
    const checkin = 'Frequência do check-in'
    for (const title of [workout, nudge, checkin]) expect(frequency(title).textContent).toContain('Quando previsto')

    await click(frequency(workout))
    await click(choice('Escolher dias'))
    expect(button('Salvar frequência').disabled).toBe(true)
    expect(host.textContent).toContain('Selecione pelo menos um dia.')
    await click(choice('Segunda-feira'))
    await click(choice('Sábado'))
    await click(button('Salvar frequência'))
    expect(policy()).toEqual({ ...saved, workoutDays: [1, 6] })
    expect(frequency(workout).textContent).toContain('Seg · Sáb')

    await click(frequency(nudge))
    await click(choice('Dias úteis (segunda a sexta)'))
    await click(button('Salvar frequência'))
    expect(policy()).toMatchObject({ workoutDays: [1, 6], nudgeDays: [1, 2, 3, 4, 5] })
    expect(frequency(nudge).textContent).toContain('Dias úteis')

    await click(frequency(checkin))
    await click(choice('Escolher dias'))
    await click(choice('Domingo'))
    await click(button('Salvar frequência'))
    expect(policy().checkinDays).toEqual([0])
    expect(frequency(checkin).textContent).toContain('Dom')

    await click(frequency(workout))
    await click(choice('Quando previsto'))
    await click(button('Salvar frequência'))
    expect(policy()).toEqual({ ...saved, workoutDays: null, nudgeDays: [1, 2, 3, 4, 5], checkinDays: [0] })
    expect(profile()).toMatchObject(channels)
  })

  it('mantém a frequência padrão ao carregar valores em branco e cancelar a edição', async () => {
    const saved = { workoutDays: [], nudgeDays: '', checkinDays: null }
    useStore.setState({ S: { ...channels, reminderPolicy: saved } })
    await render()
    const checkin = frequency('Frequência do check-in')
    expect(checkin.textContent).toContain('Quando previsto')
    await click(checkin)
    expect(choice('Quando previsto').checked).toBe(true)
    await click(choice('Dias úteis (segunda a sexta)'))
    await click(button('Cancelar'))
    expect(policy()).toEqual(saved)
  })

  it('ativa o horário silencioso no fuso do aparelho e grava apenas horários distintos', async () => {
    await render()
    const toggle = byLabel('Horário silencioso')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(host.querySelector('input[type="time"]')).toBeNull()
    expect(policy()).toBeUndefined()
    await click(toggle)
    expect(policy()).toEqual({ quiet: { on: true, from: '22:00', to: '07:00', timeZone: 'America/Belem' }, pauseUntil: null })
    expect(host.textContent).toContain('No dia seguinte')
    await changeTime(byLabel('Fim do horário silencioso'), '22:00')
    expect(policy().quiet.to).toBe('07:00')
    expect(host.querySelector('[role="alert"]').textContent).toContain('horários diferentes')
    await changeTime(byLabel('Fim do horário silencioso'), '08:15')
    expect(policy().quiet.to).toBe('08:15')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    await click(toggle)
    expect(policy().quiet).toEqual({ on: false, from: '22:00', to: '08:15', timeZone: 'America/Belem' })
    expect(profile()).toMatchObject(channels)
  })

  it('exibe e permite trocar o fuso IANA sem alterar a hora ou a pausa', async () => {
    const current = { quiet: { on: true, from: '15:00', to: '17:00', timeZone: 'America/Belem' }, pauseUntil: Date.now() + 5000 }
    useStore.setState({ S: { ...channels, reminderPolicy: current } })
    await render()
    expect(host.textContent).not.toContain('No dia seguinte')
    const picker = [...host.querySelectorAll('button')].find(el => el.textContent.includes('Fuso do horário silencioso'))
    expect(picker.textContent).toContain('America/Belem')
    await click(picker)
    await act(async () => sheetRoot.render(openPicker(vi.fn())))
    const mana = [...sheet.querySelectorAll('button')].find(el => el.textContent.trim() === 'America/Manaus')
    await click(mana)
    expect(policy()).toEqual({ quiet: { ...current.quiet, timeZone: 'America/Manaus' }, pauseUntil: current.pauseUntil })
    expect(picker.textContent).toContain('America/Manaus')
  })

  it('pausa até o começo de amanhã e volta a oferecer a pausa na expiração', async () => {
    await render()
    await click(button('Pausar até amanhã'))
    expect(policy().pauseUntil).toBe(new Date(2026, 11, 6, 0, 0).getTime())
    expect(host.querySelector('[role="status"]').textContent).toContain('Pausados até')
    await act(async () => vi.advanceTimersByTime(10 * 60 * 1000))
    expect(host.querySelector('[role="status"]').textContent).toBe('Sem pausa ativa')
    expect(button('Pausar até amanhã')).toBeTruthy()
    expect(profile()).toMatchObject(channels)
  })

  it('pausa por sete dias e permite retomar sem perder o horário silencioso', async () => {
    const quiet = { on: true, from: '21:30', to: '06:00', timeZone: 'America/Sao_Paulo' }
    useStore.setState({ S: { ...channels, reminderPolicy: { quiet, pauseUntil: null } } })
    await render()
    await click(button('Pausar por 7 dias'))
    expect(policy()).toEqual({ quiet, pauseUntil: Date.now() + 7 * 24 * 60 * 60 * 1000 })
    await click(button('Retomar lembretes'))
    expect(policy()).toEqual({ quiet, pauseUntil: null })
    expect(host.querySelector('[role="status"]').textContent).toBe('Sem pausa ativa')
    expect(profile()).toMatchObject(channels)
  })

  it('abre e fecha uma prévia visual acessível sem gravar preferências', async () => {
    await render()
    const preview = button('Ver prévia')
    const region = document.getElementById(preview.getAttribute('aria-controls'))
    expect(preview.getAttribute('aria-expanded')).toBe('false')
    expect(region.hidden).toBe(true)
    await click(preview)
    expect(preview.getAttribute('aria-expanded')).toBe('true')
    expect(region.hidden).toBe(false)
    expect(region.textContent).toContain('BudBoost · Lembrete de treino')
    await click(button('Fechar prévia'))
    expect(region.hidden).toBe(true)
    expect(profile()).toEqual(channels)
  })

  it('mantém o destino ao alterar a pausa e o horário e permite limpar pelo app', async () => {
    const preferredBrowserId = 'workout-browser'
    useStore.setState({ S: { ...channels, reminderPolicy: { preferredBrowserId } } })
    await act(async () => root.render(<><ReminderDestination /><ReminderPolicy /></>))
    await click(byLabel('Horário silencioso'))
    await click(button('Pausar por 7 dias'))
    expect(policy().preferredBrowserId).toBe(preferredBrowserId)
    await click(button('Receber em todos os dispositivos'))
    expect(policy()).toEqual({ quiet: { on: true, from: '22:00', to: '07:00', timeZone: 'America/Belem' },
      pauseUntil: Date.now() + 7 * 24 * 60 * 60 * 1000, preferredBrowserId: null })
  })
})
