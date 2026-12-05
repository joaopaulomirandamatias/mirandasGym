// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../components/CommunityRules.jsx', () => ({ publishWithRules: publish => publish(() => {}), CommunityRulesButton: () => null }))
import { api } from '../lib/api.js'
import { confirmSheet } from '../sheets.jsx'
import { ChallengePeople, CheckinSocial } from './ChallengeSocial.jsx'

vi.mock('../lib/api.js', () => ({ api: vi.fn() }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn() }))

const identity = { id: 'challenge-qa', checkinId: 'checkin-qa' }
const user = { id: 'self', name: 'Pessoa atual' }
const peer = { id: 'peer', name: 'Marina' }
const original = { id: 'original', user: peer, text: 'Bora juntos!', createdAt: 1 }
const answer = { id: 'reply', parentId: original.id, user, text: 'Obrigado pelo incentivo!', createdAt: 2 }
const reactionCounts = { cheer: 0, like: 0, together: 0 }
let host, root, onUnavailable

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  onUnavailable = vi.fn()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

const button = name => [...host.querySelectorAll('button')].find(el => el.textContent.trim() === name)
const click = async name => { await act(async () => { button(name).click() }) }
const submit = async form => { await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }) }
const commentPage = url => url.startsWith('/api/challenges/comments?')
const mount = (commentCount, initialCommentsOpen, options = {}) => act(async () => {
  root.render(<CheckinSocial identity={identity} value={{ reactionCounts, myReaction: null, commentCount }}
    userId={user.id} own onUnavailable={onUnavailable} initialCommentsOpen={initialCommentsOpen} {...options} />)
})
const writeReply = async text => {
  const field = host.querySelector('form[id] textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return field.form
}

it('loads the conversation immediately for a check-in linked from an activity notice', async () => {
  vi.mocked(api).mockResolvedValue({ comments: [original, answer], nextOffset: null })
  await mount(2, true)
  expect(api).toHaveBeenCalledExactlyOnceWith('/api/challenges/comments?id=challenge-qa&checkinId=checkin-qa', expect.any(Object))
  expect(button('2 comentários').getAttribute('aria-expanded')).toBe('true')
  expect(host.textContent).toContain(answer.text)
  expect(button('Acompanhar conversa')).toBeUndefined()
})

it('allows privately following and unfollowing a conversation under comments without sending a comment', async () => {
  let followingConversation = false
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (commentPage(url)) return { comments: [original], nextOffset: null, followingConversation }
    expect(options.method).toBe('PATCH')
    followingConversation = JSON.parse(options.body).following
    return { followingConversation }
  })
  await mount(1)
  expect(button('Acompanhar conversa')).toBeUndefined()
  await click('1 comentário')
  await click('Acompanhar conversa')
  expect(button('Deixar de acompanhar conversa')).toBeDefined()
  expect(host.textContent).toContain('Você está acompanhando esta conversa.')
  await click('1 comentário')
  await click('1 comentário')
  await click('Deixar de acompanhar conversa')
  expect(button('Acompanhar conversa')).toBeDefined()
  expect(host.textContent).toContain('Você deixou de acompanhar esta conversa.')
  const writes = vi.mocked(api).mock.calls.filter(([, options]) => options?.method)
  expect(writes).toEqual([true, false].map(following => ['/api/challenges/conversation', { method: 'PATCH', body: JSON.stringify({ ...identity, following }) }]))
})

it('keeps the server subscription choice when a write fails', async () => {
  vi.mocked(api).mockImplementation(async url => {
    if (commentPage(url)) return { comments: [original], nextOffset: null, followingConversation: true }
    throw new TypeError('offline')
  })
  await mount(1, true)
  await click('Deixar de acompanhar conversa')
  expect(button('Deixar de acompanhar conversa')).toBeDefined()
  expect(host.querySelector('[role="alert"]').textContent).toContain('Tente novamente')
})

it('uses Boa estreia for peer debuts with the same cheer reaction and count', async () => {
  vi.mocked(api).mockResolvedValue({ social: { reactionCounts: { ...reactionCounts, cheer: 1 }, myReaction: 'cheer', commentCount: 0 } })
  await mount(0, false, { own: false, debut: true })
  await click('Boa estreia! 0')
  expect(api).toHaveBeenCalledExactlyOnceWith('/api/challenges/reaction', { method: 'POST', body: JSON.stringify({ ...identity, reaction: 'cheer' }) })
  expect(button('Boa estreia! 1').getAttribute('aria-pressed')).toBe('true')
  await mount(0, false, { own: true, debut: true })
  expect(button('Boa estreia! 1')).toBeUndefined()
})

it('groups paginated replies under their original, skips orphans and offers one level of responses', async () => {
  const orphan = { ...answer, id: 'orphan-id', parentId: 'outside-page', text: 'Resposta sem pai' }
  vi.mocked(api).mockImplementation(async url => ({ comments: url.includes('offset=20') ? [answer] : [original, orphan],
    nextOffset: url.includes('offset=20') ? null : 20 }))
  await mount(2)
  await click('2 comentários')
  expect(host.textContent).not.toContain(orphan.text)
  await click('Ver mais comentários')
  const thread = host.querySelector('ul[aria-label="Respostas"]')
  expect(thread.textContent).toContain(answer.text)
  expect(thread.parentElement.textContent).toContain(original.text)
  expect([...host.querySelectorAll('button')].filter(el => el.textContent.trim() === 'Responder')).toHaveLength(1)
  expect(thread.querySelector('button').textContent.trim()).toBe('Apagar resposta')
})

it('reuses the request identifier after network failure and shows the saved reply only once', async () => {
  let attempts = 0
  vi.mocked(api).mockImplementation(async url => {
    if (commentPage(url)) return { comments: [original], nextOffset: null }
    if (++attempts === 1) throw new TypeError('offline')
    return { comment: answer, commentCount: 2 }
  })
  await mount(1)
  await click('1 comentário')
  await click('Responder')
  await submit(await writeReply(`  ${answer.text}  `))
  expect(host.querySelector('[role="alert"]').textContent).toContain('Tente novamente')
  await submit(host.querySelector('form[id]'))
  const posts = vi.mocked(api).mock.calls.filter(([url]) => url === '/api/challenges/comment').map(([, opts]) => JSON.parse(opts.body))
  expect(posts).toHaveLength(2)
  expect(posts[1]).toEqual(posts[0])
  expect(posts[0]).toEqual({ ...identity, text: answer.text, parentId: original.id, requestId: expect.any(String) })
  expect(button('2 comentários')).toBeDefined()
  expect(host.querySelectorAll('ul[aria-label="Respostas"] li')).toHaveLength(1)
})

it('uses the server count when deleting a parent with further unread replies', async () => {
  let removed = false
  const ownOriginal = { ...original, user }
  const other = { id: 'other', text: 'Comentário mantido', createdAt: 3, user: peer }
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (commentPage(url)) return { comments: removed ? [other] : [ownOriginal, answer], nextOffset: removed ? null : 20 }
    expect(options.method).toBe('DELETE')
    removed = true
    return { ok: true, commentCount: 1 }
  })
  await mount(4)
  await click('4 comentários')
  await click('Apagar comentário')
  expect(confirmSheet).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('respostas') }))
  await act(async () => confirmSheet.mock.calls[0][0].onConfirm())
  expect(button('1 comentário')).toBeDefined()
  expect(host.textContent).not.toContain(answer.text)
  expect(host.textContent).toContain(other.text)
})

it('refreshes comments when the parent becomes unavailable during submission', async () => {
  let unavailable = false
  vi.mocked(api).mockImplementation(async url => {
    if (commentPage(url)) return { comments: unavailable ? [] : [original], nextOffset: null }
    unavailable = true
    throw Object.assign(new Error('Item indisponível'), { status: 404, data: { code: 'challenge-comment-parent' } })
  })
  await mount(1)
  await click('1 comentário')
  await click('Responder')
  await submit(await writeReply(answer.text))
  expect(host.textContent).toContain('Este comentário não está mais disponível.')
  expect(host.textContent).not.toContain(original.text)
  expect(onUnavailable).not.toHaveBeenCalled()
})

it('keeps a comment under review out of the conversation and the count', async () => {
  vi.mocked(api).mockImplementation(async url => commentPage(url) ? { comments: [], nextOffset: null } : { moderation: 'pending' })
  await mount(0, true)
  const field = host.querySelector('textarea')
  const draft = 'Comentário que pede revisão.'
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, draft)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await submit(field.form)
  expect(button('0 comentários')).toBeDefined()
  expect(host.textContent).toContain('Comentário enviado para análise.')
  expect(host.textContent).not.toContain(draft)
  expect(field.value).toBe('')
})

it('supports requesting a team review of a check-in and confirms the real destination', async () => {
  vi.mocked(api).mockResolvedValue({ ok: true, destination: 'team' })
  await mount(0, false, { own: false })
  await click('Denunciar check-in')
  const form = host.querySelector('.challenge-report-form')
  form.elements.reason.value = 'privacy'
  form.elements.toTeam.checked = true
  await submit(form)
  expect(api).toHaveBeenCalledExactlyOnceWith('/api/challenges/report', {
    method: 'POST', body: JSON.stringify({ ...identity, reason: 'privacy', toTeam: true }),
  })
  expect(host.querySelector('[role="status"]').textContent).toBe('Denúncia enviada à equipe BudBoost.')
})

it('does not require the reporter to know that the post belongs to the organizer', async () => {
  vi.mocked(api).mockResolvedValue({ ok: true, destination: 'team' })
  await mount(0, false, { own: false })
  await click('Denunciar check-in')
  const form = host.querySelector('.challenge-report-form')
  form.elements.reason.value = 'abuse'
  await submit(form)
  expect(api).toHaveBeenCalledExactlyOnceWith('/api/challenges/report', {
    method: 'POST', body: JSON.stringify({ ...identity, reason: 'abuse' }),
  })
  expect(host.querySelector('[role="status"]').textContent).toContain('equipe BudBoost')
})

it('can report a blocked participant to the team from the people panel', async () => {
  vi.mocked(api).mockResolvedValue({ ok: true, destination: 'team' })
  await act(async () => root.render(<ChallengePeople challengeId={identity.id} ranking={[]} userId={user.id}
    relationships={{ following: [], blocked: [peer.id], blockedMembers: [peer] }} done={vi.fn()} />))
  const report = host.querySelector('[aria-label="Denunciar participante Marina"]')
  await act(async () => report.click())
  const form = host.querySelector('.challenge-report-form')
  form.elements.reason.value = 'abuse'
  await submit(form)
  expect(api).toHaveBeenCalledExactlyOnceWith('/api/challenges/report', {
    method: 'POST', body: JSON.stringify({ id: identity.id, targetUserId: peer.id, reason: 'abuse' }),
  })
  expect(host.querySelector('[role="status"]').textContent).toContain('equipe BudBoost')
})
