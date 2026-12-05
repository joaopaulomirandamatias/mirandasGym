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
  const group = { ...liveGroup, members: [{ userId: caio.id, name: caio.name }] }
  mocks.api.mockResolvedValueOnce({ group }).mockResolvedValueOnce({ group: { ...group, revision: 'v2', members: [] } })
  await mount(<BuddyFriendsOwner onChanged={onChanged} />)
  expect(mocks.api).not.toHaveBeenCalled()
  await click('Ver participantes e saldo')
  expect(host.textContent).toContain('12 de 12 créditos')
  await click('Remover')
  await act(async () => { await mocks.confirm.mock.calls[0][0].onConfirm() })
  expect(mocks.api.mock.calls[1][0]).toBe('/api/buddy/friends/members')
  expect(mocks.api.mock.calls[1][1].method).toBe('DELETE')
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toEqual({ memberId: caio.id, revision: 'v1' })
  expect(host.textContent).toContain('Nenhuma conta usa o saldo agora.')
  expect(onChanged).toHaveBeenCalledOnce()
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
