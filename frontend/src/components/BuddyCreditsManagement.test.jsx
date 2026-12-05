// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import BuddyFriendsOwner from './BuddyFriendsOwner.jsx'
import BuddyFriendsSheet from './BuddyFriendsSheet.jsx'
import BuddyPersonalAllocations from './BuddyPersonalAllocations.jsx'

const mocks = vi.hoisted(() => ({ api: vi.fn(), confirm: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mocks.api }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: mocks.confirm }))
vi.mock('../store/useUI.js', () => ({ useUI: selector => selector({ toast: vi.fn() }) }))

let host, root
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  mocks.api.mockReset()
  mocks.confirm.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

const mount = view => act(async () => { root.render(view) })
const button = text => [...host.querySelectorAll('button')].find(node => node.textContent.trim() === text)
async function click(text) { await act(async () => button(text).click()) }
async function type(input, value) {
  const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
  await act(async () => { set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
}

const owner = { id: 'bia', name: 'Bia' }
const caio = { id: 'caio', name: 'Caio' }
const liveGroup = { ownerId: owner.id, status: 'active', limit: 12, used: 0, available: 12,
  expiresAt: Date.now() + 86400000, revision: 'v1' }
const groupAllocations = '/api/buddy/friends/allocations'
const groupMember = { userId: caio.id, name: caio.name, used: 2, pending: 1, limit: null, available: 9 }
const groupQuota = { limit: 12, used: 2, available: 9, expiresAt: liveGroup.expiresAt, revision: 'cycle-a',
  ownerAvailable: 9, managed: false, members: [groupMember] }

it('shows usage and reservations and submits a full revised allocation sheet', async () => {
  const students = [{ userId: caio.id, name: caio.name, used: 2, pending: 1, limit: null, available: 8 }]
  const initial = { revision: 'a1', managed: false, limit: 12, usable: 8, ownerAvailable: 8, available: 8, students }
  const updated = { ...initial, managed: true, revision: 'a2', ownerAvailable: 6, students: [{ ...students[0], limit: 5 }] }
  mocks.api.mockResolvedValueOnce(initial).mockResolvedValueOnce(updated)
  await mount(<BuddyPersonalAllocations />)
  expect(host.textContent).toContain('2 usados · 1 reservados')
  const input = host.querySelector('input')
  expect(input.min).toBe('3')
  await type(input, '5')
  await click('Salvar cotas')
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toEqual({ revision: 'a1', allocations: [{ userId: caio.id, limit: 5 }] })
  expect(host.textContent).toContain('6 disponíveis para você')
})

it('lets the group owner inspect assigned members and remove one with the latest revision', async () => {
  const onChanged = vi.fn()
  const group = { ...liveGroup, available: 8, monthlyCredits: 8, extraCredits: 14, members: [{ userId: caio.id, name: caio.name }] }
  mocks.api.mockResolvedValueOnce({ group }).mockResolvedValueOnce({ group: { ...group, revision: 'v2', members: [] } })
  await mount(<BuddyFriendsOwner onChanged={onChanged} />)
  expect(mocks.api).not.toHaveBeenCalled()
  await click('Ver participantes e saldo')
  expect(host.textContent).toContain('8 de 12 créditos da franquia do ciclo')
  expect(host.textContent).toContain('Saldo avulso de recarga de 14 créditos. O saldo fica guardado entre ciclos elegíveis.')
  await click('Remover')
  await act(async () => { await mocks.confirm.mock.calls[0][0].onConfirm() })
  expect(mocks.api.mock.calls[1][0]).toBe('/api/buddy/friends/members')
  expect(mocks.api.mock.calls[1][1].method).toBe('DELETE')
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toEqual({ memberId: caio.id, revision: 'v1' })
  expect(host.textContent).toContain('Nenhuma conta usa o saldo agora.')
  expect(onChanged).toHaveBeenCalledOnce()
})

it('lets the group owner opt in to quotas and preserves the minimum for already used and reserved credits', async () => {
  const onChanged = vi.fn()
  mocks.api.mockResolvedValueOnce(groupQuota).mockResolvedValueOnce({ ...groupQuota, managed: true,
    revision: 'cycle-b', ownerAvailable: 7, members: [{ ...groupMember, limit: 5, available: 2 }] })
  await mount(<BuddyFriendsOwner onChanged={onChanged} />)
  expect(mocks.api).not.toHaveBeenCalled()
  await click('Gerenciar cotas de créditos')
  expect(mocks.api.mock.calls[0][0]).toBe(groupAllocations)
  expect(host.textContent).toContain('o saldo fica compartilhado até você salvar as cotas')
  expect(host.textContent).toContain('2 usados · 1 reservados')
  expect(host.querySelector('time').dateTime).toBe(new Date(liveGroup.expiresAt).toISOString())
  const input = host.querySelector('input')
  expect(input.min).toBe('3')
  expect(input.value).toBe('3')
  await type(input, '2')
  expect(button('Salvar cotas').disabled).toBe(true)
  await type(input, '5')
  await click('Salvar cotas')
  expect(mocks.api.mock.calls[1][0]).toBe(groupAllocations)
  expect(mocks.api.mock.calls[1][1].method).toBe('PUT')
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toEqual({ revision: 'cycle-a', allocations: [{ userId: caio.id, limit: 5 }] })
  expect(host.textContent).toContain('7 disponíveis para você')
  expect(host.textContent).not.toContain('o saldo fica compartilhado até você salvar as cotas')
  expect(onChanged).toHaveBeenCalledOnce()
})

it.each(['allocations-changed', 'allocation-over-budget'])('applies the updated group balance after %s and lets the owner reduce the quota', async code => {
  const original = { ...groupQuota, managed: true, members: [{ ...groupMember, limit: 8 }] }
  const afterRefund = { ...original, revision: 'after-refund', limit: 8, available: 5, ownerAvailable: 2,
    members: [{ ...groupMember, limit: 6 }] }
  mocks.api.mockResolvedValueOnce(original)
    .mockRejectedValueOnce({ status: 409, data: { code, current: afterRefund } })
    .mockResolvedValueOnce({ ...afterRefund, revision: 'saved', members: [{ ...groupMember, limit: 5 }] })
  await mount(<BuddyFriendsOwner onChanged={vi.fn()} />)
  await click('Gerenciar cotas de créditos')
  const input = host.querySelector('input')
  await type(input, '9')
  await click('Salvar cotas')
  expect(host.querySelector('[role="alert"]').textContent).toMatch(/saldo/)
  expect(input.max).toBe('8')
  expect(input.value).toBe('6')
  await type(input, '5')
  await click('Salvar cotas')
  expect(JSON.parse(mocks.api.mock.calls[2][1].body)).toEqual({ revision: 'after-refund', allocations: [{ userId: caio.id, limit: 5 }] })
  expect(host.textContent).toContain('Cotas do Buddy atualizadas.')
})

it('clears group quota details after the active cycle ends', async () => {
  mocks.api.mockResolvedValueOnce(groupQuota).mockRejectedValueOnce({ status: 404, data: { code: 'group-cycle-required' } })
  await mount(<BuddyFriendsOwner onChanged={vi.fn()} />)
  await click('Gerenciar cotas de créditos')
  expect(host.textContent).toContain('Caio')
  await click('Atualizar cotas')
  expect(host.textContent).toContain('ciclo ativo do grupo de amigos')
  expect(host.textContent).not.toContain('Caio')
  expect(button('Salvar cotas')).toBeUndefined()
})

it('allows an admin to start an entitlement cycle for chosen accounts', async () => {
  mocks.api.mockResolvedValueOnce({ group: null }).mockResolvedValueOnce({ group: { ...liveGroup, memberIds: [owner.id, caio.id] } })
  await mount(<BuddyFriendsSheet owner={owner} users={[owner, caio]} />)
  expect(mocks.api.mock.calls[0][0]).toBe('/api/admin/buddy/friends?ownerId=bia')
  await type(host.querySelector('[type=number]'), '12')
  await type(host.querySelector('[type=datetime-local]'), '2099-12-15T20:30')
  await type(host.querySelector('[type=search]'), 'caio')
  await click('Adicionar Caio')
  await click('Iniciar ciclo')
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toMatchObject({ ownerId: owner.id, action: 'start',
    revision: null, memberIds: [owner.id, caio.id], limit: 12 })
  expect(host.textContent).toContain('12 de 12 créditos disponíveis')
})

it('explains an admin closure blocked by a shared topup or open checkout', async () => {
  mocks.api.mockResolvedValueOnce({ group: { ...liveGroup, memberIds: [owner.id, caio.id] } })
    .mockRejectedValueOnce({ status: 409, data: { code: 'group-topups-active' } })
  await mount(<BuddyFriendsSheet owner={owner} users={[owner, caio]} />)
  await click('Encerrar ciclo')
  await act(async () => { await mocks.confirm.mock.calls[0][0].onConfirm() })
  expect(host.querySelector('[role="alert"]').textContent).toContain('saldo de recarga ou um checkout em andamento')
  expect(host.textContent).toContain('12 de 12 créditos disponíveis na franquia do ciclo')
})
