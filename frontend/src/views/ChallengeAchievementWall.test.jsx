// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../components/CommunityRules.jsx', () => ({ publishWithRules: publish => publish(() => {}), CommunityRulesButton: () => null }))
import ChallengeAchievementWall from './ChallengeAchievementWall.jsx'

const mocks = vi.hoisted(() => ({ api: vi.fn(), confirmSheet: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mocks.api }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: mocks.confirmSheet }))

const challengeId = 'challenge-fixture'
const endpoint = '/api/challenges/achievements'
const list = (offset = 0, group = challengeId) => `${endpoint}?id=${group}&offset=${offset}`
const detail = id => `${endpoint}?id=${challengeId}&publicationId=${id}`
const page = (items = [], nextOffset = null, ownAchievements = []) => ({ items, nextOffset, ownAchievements })
const peer = { id: 'publication-peer', key: 'days7', label: '7 dias de treino', author: { name: 'Rita', email: 'privado@exemplo.test' },
  mine: false, personalNote: 'Nota privada de treino' }
const mine = { id: 'publication-mine', key: 'hours10', label: '10 horas de treino', author: { name: 'Ana' }, mine: true }
const unavailable = () => Promise.reject(Object.assign(new Error('Detalhe interno do servidor'), { status: 404 }))
let host, root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

const mount = (props = {}) => act(async () => { root.render(<ChallengeAchievementWall challengeId={challengeId} {...props} />) })
const button = text => [...host.querySelectorAll('button')].find(node => node.textContent.trim() === text)
const action = name => host.querySelector(`button[aria-label="${name}"]`)
const click = node => act(async () => node.click())
const confirm = () => act(async () => { await mocks.confirmSheet.mock.lastCall[0].onConfirm() })

it('uses the server page pointer after the visibility filter and opens the chosen publication', async () => {
  const second = { ...peer, id: 'publication-second', key: 'days15', label: '15 dias de treino', author: { name: 'Bia' } }
  mocks.api.mockImplementation(async url => {
    if (url === list()) return page([peer, { label: 'Entrada inválida' }], 10)
    if (url === list(10)) return page([peer, second])
    if (url === detail(second.id)) return { item: second }
    throw new Error('Unexpected wall request')
  })
  const openAchievement = vi.fn()
  await mount({ openAchievement })
  expect(host.textContent).toContain('7 dias de treino')
  expect(host.textContent).not.toContain('privado@exemplo.test')
  expect(host.textContent).not.toContain('Nota privada de treino')
  expect(host.textContent).not.toContain('Entrada inválida')
  expect(button('Retirar do mural')).toBeUndefined()

  await click(button('Ver mais conquistas'))
  expect(mocks.api).toHaveBeenCalledWith(list(10), { cache: 'no-store' })
  expect(host.querySelectorAll('ul[aria-label="Conquistas publicadas"] li')).toHaveLength(2)
  expect(button('Ver mais conquistas')).toBeUndefined()
  await click(action('Abrir 15 dias de treino de Bia'))
  expect(openAchievement).toHaveBeenCalledWith(second.id)

  await mount({ publicationId: second.id, openAchievement })
  expect(mocks.api).toHaveBeenCalledWith(detail(second.id), { cache: 'no-store' })
  expect(document.activeElement.textContent).toBe('Conquista compartilhada')
  expect(host.textContent).toContain('15 dias de treino')
  expect(host.textContent).not.toContain('7 dias de treino')
  expect(button('Retirar do mural')).toBeUndefined()
})

it('asks for consent before publishing an achievement previously shared only by notice and lets the owner withdraw it', async () => {
  const candidate = { key: mine.key, label: mine.label, earned: true, publicationId: null, shared: true }
  let published = false
  mocks.api.mockImplementation(async (url, options) => {
    if (url === list()) return published
      ? page([mine], null, [{ ...candidate, publicationId: mine.id }]) : page([], null, [candidate])
    if (url === endpoint && options.method === 'POST') { published = true; return { item: mine } }
    if (url === detail(mine.id) && options.method === 'DELETE') { published = false; return { ok: true } }
    throw new Error('Unexpected wall request')
  })
  await mount()
  expect(host.textContent).toContain('Meu progresso')
  await click(button('Publicar no mural'))
  expect(mocks.api).toHaveBeenCalledTimes(1)
  expect(mocks.confirmSheet.mock.lastCall[0].message).toContain('Os participantes ativos do desafio podem ver seu nome e o nome da conquista.')
  expect(mocks.confirmSheet.mock.lastCall[0].message).toContain('Publicar no mural não repete um aviso já enviado.')
  await confirm()
  expect(mocks.api).toHaveBeenCalledWith(endpoint, { method: 'POST', body: JSON.stringify({ id: challengeId, achievement: mine.key }) })
  expect(host.textContent).toContain('Conquista publicada no mural.')
  expect(action('Abrir 10 horas de treino de você')).not.toBeNull()

  await click(button('Retirar do mural'))
  expect(mocks.confirmSheet.mock.lastCall[0].message).toContain('o aviso antigo deixa de abrir a publicação.')
  await confirm()
  expect(mocks.api).toHaveBeenCalledWith(detail(mine.id), { method: 'DELETE' })
  expect(host.textContent).toContain('Conquista retirada do mural.')
  expect(action('Abrir 10 horas de treino de você')).toBeNull()
  expect(button('Publicar no mural')).toBeDefined()
})

it('uses the detail endpoint and shows no information for a withdrawn publication opened from a notice', async () => {
  mocks.api.mockImplementation(url => url === detail('withdrawn') ? unavailable() : Promise.resolve(page()))
  await mount({ publicationId: 'withdrawn' })
  expect(mocks.api).toHaveBeenCalledExactlyOnceWith(detail('withdrawn'), { cache: 'no-store' })
  expect(host.textContent).toContain('Esta conquista não está mais disponível')
  expect(host.textContent).not.toContain('Detalhe interno do servidor')
  await click(button('Voltar ao mural'))
  expect(mocks.api).toHaveBeenCalledWith(list(), { cache: 'no-store' })
  expect(document.activeElement.textContent).toBe('Mural de conquistas')
})

it('keeps older servers without the wall compatible', async () => {
  mocks.api.mockImplementation(unavailable)
  await mount()
  expect(host.textContent).toBe('')
})

it('drops earlier pages when the server cuts access to the wall', async () => {
  mocks.api.mockImplementation(url => url === list() ? Promise.resolve(page([peer], 25)) : unavailable())
  await mount()
  expect(host.textContent).toContain(peer.label)
  await click(button('Ver mais conquistas'))
  expect(host.textContent).toBe('')
})

it('ignores a response from the wall of a challenge that was just closed', async () => {
  let leave
  const old = new Promise(resolve => { leave = resolve })
  mocks.api.mockImplementation(url => url === list() ? old : Promise.resolve(page()))
  await mount()
  await mount({ challengeId: 'another-challenge' })
  expect(mocks.api).toHaveBeenCalledWith(list(0, 'another-challenge'), { cache: 'no-store' })
  await act(async () => leave(page([peer])))
  expect(host.textContent).toContain('Nenhuma conquista publicada')
  expect(host.textContent).not.toContain(peer.label)
})
