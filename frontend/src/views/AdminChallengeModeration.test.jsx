// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Admin from './Admin.jsx'
import AdminChallengeModeration from './AdminChallengeModeration.jsx'

const mock = vi.hoisted(() => ({ api: vi.fn(), apiBlob: vi.fn(), confirm: vi.fn(), sheet: vi.fn(), brand: false, config: null, admin: true }))
vi.mock('../lib/api.js', () => ({ api: mock.api, apiBlob: mock.apiBlob }))
vi.mock('../lib/brand.js', async original => ({ ...await original(), get BUD_BRANDING() { return mock.brand } }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: mock.confirm }))
vi.mock('../store/useStore.js', () => {
  const snapshot = () => ({ user: { id: 'admin-a', admin: mock.admin }, config: mock.config, S: {} })
  const useStore = selector => selector ? selector(snapshot()) : snapshot()
  useStore.getState = snapshot
  return { useStore }
})
vi.mock('../store/useUI.js', () => {
  const snapshot = () => ({ toast: vi.fn(), openSheet: mock.sheet })
  const useUI = selector => selector ? selector(snapshot()) : snapshot()
  useUI.getState = snapshot
  return { useUI }
})
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn(), useLocation: () => ({ state: null }) }))
vi.mock('./AdminCoach.jsx', () => ({ default: () => null }))

const path = '/api/admin/challenges/moderation'
const now = 1796509200000
const checkin = { id: 'check/p1', challengeId: 'class 1', challengeTitle: 'Corrida em grupo', kind: 'checkin', reason: 'privacy', createdAt: now,
  author: { id: 'user-1', name: 'Ana' }, canViewPhoto: true, photoBytes: 128 }
const comment = { id: 'comment1', challengeId: 'class1', challengeTitle: 'Treino em casa', kind: 'comment', reason: 'explicit', createdAt: now, text: '<b>Texto denunciado</b>' }
const member = { id: 'account1', challengeId: 'class1', challengeTitle: 'Turma da tarde', kind: 'member', reason: 'abuse', createdAt: now,
  author: { id: 'user-1', name: 'Ana' }, reporter: { id: 'reporter-1', name: 'Relato reservado' } }
const screened = { id: 'screen1', challengeId: 'class1', challengeTitle: 'Projeto férias', kind: 'screened-comment', reason: 'spam', createdAt: now, text: 'Comentário retido' }
const newPage = (items = [], nextOffset = null) => ({ items, nextOffset })
const httpError = status => Object.assign(new Error('Raw service details'), { status })
const listCalls = () => mock.api.mock.calls.filter(([url]) => url.startsWith(`${path}?`))
const dispatch = (el, text) => {
  const button = [...el.querySelectorAll('button')].find(button => button.textContent === text)
  expect(button, text).toBeTruthy()
  act(() => button.click())
}
const item = (el, title) => [...el.querySelectorAll('li')].find(li => li.querySelector('h3')?.textContent === title)
const names = row => [...row.querySelectorAll('button')].map(button => button.textContent)
const settle = () => act(async () => {})
let root, host
function render(el) {
  act(() => root.render(el))
  return host
}
async function open(props) {
  render(<AdminChallengeModeration {...props} />)
  dispatch(host, 'Abrir fila')
  await settle()
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  mock.api.mockReset().mockResolvedValue(newPage())
  mock.apiBlob.mockReset()
  mock.confirm.mockReset()
  mock.sheet.mockReset()
  mock.admin = true
  mock.brand = false
  mock.config = null
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('Admin challenge moderation', () => {
  it('keeps Admin unchanged without the feature and loads the BudBoost queue only when requested', async () => {
    mock.api.mockImplementation(async url => url === '/api/admin/users' ? { users: [{ id: 'user-1', name: 'Ana' }] } : newPage([member]))
    render(<Admin />)
    await settle()
    expect(host.textContent).toContain('Ana')
    expect(host.textContent).not.toContain('Moderação dos Desafios')
    expect(listCalls()).toEqual([])

    mock.brand = true
    mock.config = { challenges: { enabled: false } }
    render(<Admin />)
    expect(host.textContent).toContain('Moderação dos Desafios')
    expect(listCalls()).toEqual([])
    dispatch(host, 'Abrir fila')
    await settle()
    expect(listCalls()).toEqual([[`${path}?offset=0`, { cache: 'no-store' }]])
    dispatch(item(host, member.challengeTitle), 'Ver conta')
    expect(mock.sheet).toHaveBeenCalledOnce()

    mock.admin = false
    render(<Admin />)
    expect(host.textContent).toBe('')
    expect(listCalls()).toHaveLength(1)
  })

  it('shows only the actions allowed for each case and omits the reporter', async () => {
    let items = [checkin, comment, member, screened, { ...screened, id: 'screen2', challengeTitle: 'Corrida leve' }]
    const sent = []
    mock.api.mockImplementation(async (url, init) => {
      if (init.method !== 'POST') return newPage(items)
      expect(url).toBe(path)
      const body = JSON.parse(init.body)
      sent.push(body)
      items = items.filter(entry => entry.id !== body.id)
      return { ok: true }
    })
    await open({ accountIds: new Set(['user-1']), openAccount: vi.fn() })
    expect(host.textContent).toContain('Conteúdo explícito')
    expect(host.textContent).toContain('<b>Texto denunciado</b>')
    expect(host.querySelector('li b')).toBeNull()
    expect(host.textContent).not.toContain('Relato reservado')
    expect(host.textContent).not.toContain('reporter-1')
    expect(names(item(host, checkin.challengeTitle))).toEqual(['Ver foto denunciada', 'Ocultar conteúdo', 'Arquivar denúncia'])
    expect(names(item(host, comment.challengeTitle))).toEqual(['Ocultar conteúdo', 'Arquivar denúncia'])
    expect(names(item(host, member.challengeTitle))).toEqual(['Ver conta', 'Arquivar denúncia'])
    expect(names(item(host, screened.challengeTitle))).toEqual(['Aprovar comentário', 'Recusar comentário'])
    expect(mock.apiBlob).not.toHaveBeenCalled()

    dispatch(item(host, screened.challengeTitle), 'Aprovar comentário')
    await settle()
    expect(host.textContent).toContain('Comentário aprovado.')
    dispatch(item(host, checkin.challengeTitle), 'Ocultar conteúdo')
    expect(sent).toHaveLength(1)
    await act(() => mock.confirm.mock.lastCall[0].onConfirm())
    dispatch(item(host, member.challengeTitle), 'Arquivar denúncia')
    await settle()
    dispatch(item(host, 'Corrida leve'), 'Recusar comentário')
    await act(() => mock.confirm.mock.lastCall[0].onConfirm())
    expect(sent).toEqual([
      { id: screened.id, challengeId: screened.challengeId, action: 'approve' },
      { id: checkin.id, challengeId: checkin.challengeId, action: 'hide' },
      { id: member.id, challengeId: member.challengeId, action: 'dismiss' },
      { id: 'screen2', challengeId: screened.challengeId, action: 'dismiss' },
    ])
    expect(host.textContent).toContain('Comentário recusado.')
    expect(host.querySelectorAll('li')).toHaveLength(1)
  })

  it('paginates and ignores an older response when the Admin refreshes', async () => {
    let finishPage
    mock.api.mockResolvedValueOnce(newPage([checkin], 25)).mockImplementationOnce(() => new Promise(resolve => { finishPage = resolve }))
      .mockResolvedValueOnce(newPage([member], 25)).mockResolvedValueOnce(newPage([member, screened]))
    await open({ tick: 0 })
    dispatch(host, 'Carregar mais casos')
    render(<AdminChallengeModeration tick={1} />)
    await settle()
    act(() => finishPage(newPage([comment])))
    await settle()
    expect(host.textContent).not.toContain(comment.challengeTitle)
    expect(host.textContent).toContain(member.challengeTitle)
    dispatch(host, 'Carregar mais casos')
    await settle()
    expect(listCalls().map(([url]) => url)).toEqual([`${path}?offset=0`, `${path}?offset=25`, `${path}?offset=0`, `${path}?offset=25`])
    expect(host.querySelectorAll('li')).toHaveLength(2)
  })

  it('fetches only an authorized photo when opened and revokes its URL when closed', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo-test')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    mock.api.mockResolvedValueOnce(newPage([checkin, { ...checkin, id: 'no-size', challengeTitle: 'Foto sem dados', photoBytes: 0 }]))
    mock.apiBlob.mockResolvedValue(new Blob(['fixture']))
    await open()
    expect(mock.apiBlob).not.toHaveBeenCalled()
    expect(names(item(host, 'Foto sem dados'))).not.toContain('Ver foto denunciada')
    dispatch(item(host, checkin.challengeTitle), 'Ver foto denunciada')
    await settle()
    expect(mock.apiBlob).toHaveBeenCalledExactlyOnceWith(`${path}/photo?challengeId=class+1&id=check%2Fp1`, { expectSize: 128 })
    expect(create.mock.lastCall[0].type).toBe('image/png')
    expect(host.querySelector('img').getAttribute('src')).toBe('blob:photo-test')
    dispatch(host, 'Fechar fila')
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:photo-test')
    expect(host.querySelector('img')).toBeNull()
  })

  it('handles forbidden and late photos without exposing an object URL or provider errors', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:must-not-exist')
    let finishPhoto
    mock.api.mockResolvedValueOnce(newPage([checkin]))
    mock.apiBlob.mockRejectedValueOnce(httpError(403)).mockImplementationOnce(() => new Promise(resolve => { finishPhoto = resolve }))
    await open()
    const row = item(host, checkin.challengeTitle)
    dispatch(row, 'Ver foto denunciada')
    await settle()
    expect(row.textContent).toContain('A foto já não está disponível para revisão.')
    expect(row.textContent).not.toContain('Raw service details')
    dispatch(row, 'Fechar foto')
    dispatch(row, 'Ver foto denunciada')
    dispatch(row, 'Fechar foto')
    act(() => finishPhoto(new Blob(['late'])))
    await settle()
    expect(create).not.toHaveBeenCalled()
    expect(host.querySelector('img')).toBeNull()
  })

  it('clears visible cases on denial, retries, and hides an unavailable endpoint', async () => {
    mock.api.mockResolvedValueOnce(newPage([checkin])).mockRejectedValueOnce(httpError(403)).mockRejectedValueOnce(httpError(404))
    await open({ tick: 0 })
    expect(host.textContent).toContain(checkin.challengeTitle)
    render(<AdminChallengeModeration tick={1} />)
    await settle()
    expect(host.querySelector('[role=alert]').textContent).toContain('Seu acesso à fila de moderação não está disponível.')
    expect(host.textContent).not.toContain(checkin.challengeTitle)
    dispatch(host, 'Tentar novamente')
    await settle()
    expect(host.querySelector('section')).toBeNull()
  })

  it('refreshes an expired decision without displaying it as a success', async () => {
    mock.api.mockResolvedValueOnce(newPage([screened])).mockRejectedValueOnce(httpError(409)).mockResolvedValueOnce(newPage())
    await open()
    dispatch(item(host, screened.challengeTitle), 'Aprovar comentário')
    await settle()
    expect(host.querySelector('[role=alert]').textContent).toContain('O caso mudou ou já foi encerrado.')
    expect(host.textContent).not.toContain('Comentário aprovado.')
    expect(host.textContent).toContain('Sem casos pendentes.')
    expect(listCalls()).toHaveLength(2)
  })
})
