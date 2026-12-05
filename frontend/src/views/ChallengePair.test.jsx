// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ChallengePair from './ChallengePair.jsx'

const { api, confirmSheet } = vi.hoisted(() => ({ api: vi.fn(), confirmSheet: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api }))
vi.mock('../sheets.jsx', () => ({ confirmSheet }))

const weekStart = '2026-11-30'
const partner = { id: 'ana', name: 'Ana' }
const empty = { pair: null, available: [partner], weekStart }
const awaiting = { targetDays: 6, weekStart, confirmed: false, proposedByMe: false, completedDays: 0 }
const endpoint = '/api/challenges/pair'
let container, root

function projection(status, extra = {}) {
  return { ...empty, available: [], pair: { id: 'pair-a', status, partner, goal: null, cheers: [], ...extra } }
}

function render(id = 'group-a') {
  return act(async () => root.render(<ChallengePair challengeId={id} />))
}

function button(label) {
  return [...container.querySelectorAll('button')].find(node => node.textContent.trim() === label)
}

async function click(label) {
  await act(async () => button(label).click())
}

async function choose(value) {
  await act(async () => {
    const select = container.querySelector('select')
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function enter(value) {
  await act(async () => {
    const field = container.querySelector('input[type="number"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const post = (operation, data) => [endpoint, {
  method: 'POST', body: JSON.stringify({ id: 'group-a', operation, ...data }),
}]

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  api.mockReset()
  confirmSheet.mockReset()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => { act(() => root.unmount()); container.remove() })

it('loads eligible members and sends one private invite while the request is pending', async () => {
  let complete
  api.mockResolvedValueOnce(empty).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  await render()
  expect(api).toHaveBeenCalledExactlyOnceWith(`${endpoint}?id=group-a`, { cache: 'no-store' })
  expect(button('Enviar convite privado').disabled).toBe(true)
  expect(container.querySelector('select').labels[0].textContent).toContain('Participante para convidar')
  await choose('ana')
  await act(async () => {
    const send = button('Enviar convite privado')
    send.click()
    send.click()
  })
  expect(api).toHaveBeenCalledTimes(2)
  expect(api).toHaveBeenLastCalledWith(...post('invite', { userId: 'ana' }))
  expect(button('Enviar convite privado').disabled).toBe(true)
  expect(container.querySelector('select').disabled).toBe(true)
  expect(container.textContent).toContain('Salvando')
  await act(async () => { complete(projection('outgoing')) })
  expect(container.textContent).toContain('Aguardando a resposta de Ana')
  expect(container.textContent).toContain('Convite privado enviado.')
  expect(button('Aceitar convite')).toBeUndefined()
})

it('accepts an incoming invitation and opens the active pair controls', async () => {
  api.mockResolvedValueOnce(projection('incoming')).mockResolvedValueOnce(projection('active'))
  await render()
  expect(container.textContent).toContain('Ana convidou você')
  expect(button('Boa!')).toBeUndefined()
  await click('Aceitar convite')
  expect(api).toHaveBeenLastCalledWith(...post('accept', { pairId: 'pair-a' }))
  expect(container.textContent).toContain('Você está em dupla com Ana')
  expect(container.textContent).toContain('Só contam check-ins compartilhados e aprovados desde a formação da dupla.')
  expect(button('Boa!')).toBeDefined()
})

it.each([
  ['incoming', 'Recusar convite', 'Convite recusado.'],
  ['outgoing', 'Cancelar convite', 'Convite cancelado.'],
])('removes an %s invitation without showing a pair termination dialog', async (status, action, notice) => {
  api.mockResolvedValueOnce(projection(status)).mockResolvedValueOnce(empty)
  await render()
  await click(action)
  expect(api).toHaveBeenLastCalledWith(...post('end', { pairId: 'pair-a' }))
  expect(confirmSheet).not.toHaveBeenCalled()
  expect(container.textContent).toContain(notice)
})

it('proposes an integer between 1 and 14 and leaves confirmation to the partner', async () => {
  api.mockResolvedValueOnce(projection('active')).mockResolvedValueOnce(projection('active', {
    goal: { ...awaiting, targetDays: 14, proposedByMe: true },
  }))
  await render()
  for (const value of ['0', '15', '2.5']) {
    await enter(value)
    expect(button('Propor meta').disabled).toBe(true)
  }
  await enter('14')
  expect(button('Propor meta').disabled).toBe(false)
  await click('Propor meta')
  expect(api).toHaveBeenLastCalledWith(...post('goal', { pairId: 'pair-a', targetDays: 14, weekStart }))
  expect(container.textContent).toContain('Você propôs 14 dias')
  expect(container.textContent).toContain('Aguardando a confirmação de Ana.')
  expect(button('Confirmar meta')).toBeUndefined()
})

it('confirms the partner’s proposal and shows server-calculated progress', async () => {
  api.mockResolvedValueOnce(projection('active', { goal: awaiting }))
    .mockResolvedValueOnce(projection('active', { goal: { ...awaiting, confirmed: true, completedDays: 4 } }))
  await render()
  expect(container.textContent).toContain('Ana propôs 6 dias')
  await click('Confirmar meta')
  expect(api).toHaveBeenLastCalledWith(...post('confirm-goal', { pairId: 'pair-a', targetDays: 6, weekStart }))
  expect(container.querySelector('progress').value).toBe(4)
  expect(container.querySelector('progress').max).toBe(6)
  expect(container.textContent).toContain('4 de 6 dias')
  expect(button('Confirmar meta')).toBeUndefined()
})

it('refreshes a stale proposal before allowing any more actions', async () => {
  let reloaded
  api.mockResolvedValueOnce(projection('active', { goal: awaiting }))
    .mockRejectedValueOnce({ status: 409, message: 'A meta mudou. Confira a proposta atual.' })
    .mockReturnValueOnce(new Promise(resolve => { reloaded = resolve }))
  await render()
  await click('Confirmar meta')
  expect(button('Confirmar meta')).toBeUndefined()
  expect(button('Boa!')).toBeUndefined()
  expect(api).toHaveBeenLastCalledWith(`${endpoint}?id=group-a`, { cache: 'no-store' })
  await act(async () => { reloaded({ ...projection('active'), weekStart: '2026-12-07' }) })
  expect(container.querySelector('[role="alert"]').textContent).toBe('A meta mudou. Confira a proposta atual.')
  expect(container.querySelector('time').getAttribute('datetime')).toBe('2026-12-07')
  expect(button('Propor meta')).toBeDefined()
})

it('offers only predefined incentives and attributes the returned history privately', async () => {
  const earlier = { id: 'cheer-a', mine: false, code: 'boa', createdAt: 1796396400000 }
  const mine = { id: 'cheer-b', mine: true, code: 'constancia', createdAt: 1796396460000 }
  api.mockResolvedValueOnce(projection('active', { cheers: [earlier] })).mockResolvedValueOnce(projection('active', {
    cheers: [earlier, mine, { ...mine, id: 'other', code: 'freeform' }],
  }))
  await render()
  expect([...container.querySelectorAll('[aria-label="Enviar incentivo privado"] button')].map(item => item.textContent.trim()))
    .toEqual(['Boa!', 'Bora treinar!', 'Valeu pela constância!'])
  expect(container.querySelector('textarea')).toBeNull()
  await click('Valeu pela constância!')
  expect(api).toHaveBeenLastCalledWith(...post('cheer', { pairId: 'pair-a', code: 'constancia' }))
  const items = [...container.querySelectorAll('[aria-label="Incentivos recentes"] li')]
  expect(items.map(item => item.querySelector('span').textContent)).toEqual(['Você · Valeu pela constância!', 'Ana · Boa!'])
  expect(container.textContent).toContain('Incentivo enviado.')
})

it('asks for confirmation before ending an active pair', async () => {
  api.mockResolvedValueOnce(projection('active')).mockResolvedValueOnce(empty)
  await render()
  await click('Encerrar dupla')
  expect(api).toHaveBeenCalledTimes(1)
  expect(confirmSheet).toHaveBeenCalledWith(expect.objectContaining({ title: 'Encerrar a dupla?', danger: true }))
  await act(async () => { await confirmSheet.mock.calls[0][0].onConfirm() })
  expect(api).toHaveBeenLastCalledWith(...post('end', { pairId: 'pair-a' }))
  expect(container.textContent).toContain('Dupla encerrada.')
  expect(button('Boa!')).toBeUndefined()
})

it('discards the former challenge’s pending response after switching challenges', async () => {
  let complete
  api.mockResolvedValueOnce(projection('incoming')).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    .mockResolvedValueOnce({ ...empty, available: [] })
  await render()
  await click('Aceitar convite')
  await render('group-b')
  await act(async () => { complete(projection('active')) })
  expect(container.textContent).toContain('Nenhum participante está disponível')
  expect(container.textContent).not.toContain('Ana')
  expect(api).toHaveBeenLastCalledWith(`${endpoint}?id=group-b`, { cache: 'no-store' })
})

it('lets the user retry loading and removes private information after access is lost', async () => {
  api.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(projection('active'))
    .mockRejectedValueOnce({ status: 404, message: 'Dupla indisponível.' })
  await render()
  expect(container.querySelector('[role="alert"]').textContent).toMatch(/Não foi possível carregar/)
  await click('Tentar novamente')
  expect(container.textContent).toContain('Ana')
  await click('Boa!')
  expect(container.querySelector('[role="alert"]').textContent).toBe('Dupla indisponível.')
  expect(container.textContent).not.toContain('Ana')
  expect(button('Tentar novamente')).toBeDefined()
})
