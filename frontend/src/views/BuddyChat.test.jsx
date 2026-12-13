// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import BuddyChat from './BuddyChat.jsx'

const mocks = vi.hoisted(() => ({ api: vi.fn(), confirm: vi.fn(), nav: vi.fn(), locationState: null, search: '',
  user: null, server: '', mobile: false }))
vi.mock('../lib/api.js', () => ({ api: mocks.api, IS_APPLE: false, IS_ANDROID: false, BIO: '' }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: mocks.confirm }))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.nav, useLocation: () => ({ state: mocks.locationState, search: mocks.search }) }))
vi.mock('../store/useStore.js', () => {
  const getState = () => ({ user: mocks.user, sync: { server: mocks.server } })
  return { useStore: Object.assign(selector => selector ? selector(getState()) : getState(), { getState }) }
})
vi.mock('../lib/mobile.js', async original => ({ ...await original(), get MOBILE() { return mocks.mobile } }))

const account = (overrides = {}) => ({
  enabled: true, access: true, plan: 'buddy', credits: 2, price: 1, consent: true, history: [],
  disclosure: { version: 7, text: 'A pergunta é enviada à OpenAI.' },
  limits: { questionChars: 1400, history: 50 },
  ...overrides
})
const answer = (request, overrides = {}) => ({
  requestId: request.requestId, question: request.question, answer: 'Comece devagar.',
  sources: [], createdAt: Date.now(), ...overrides
})
const sendCalls = () => mocks.api.mock.calls.filter(([endpoint]) => endpoint === '/api/buddy/chat')
  .map(([, options]) => JSON.parse(options.body))
const apiError = (code, status, extra) => Object.assign(new Error(code), { status, data: { code, ...extra } })

let host, root
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  mocks.api.mockReset()
  mocks.confirm.mockReset()
  mocks.nav.mockReset()
  mocks.locationState = null
  mocks.search = ''
  mocks.user = { id: 'first-account' }
  mocks.server = 'https://budboost.test'
  mocks.mobile = false
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const mount = () => act(async () => { root.render(<BuddyChat />) })
const button = text => [...host.querySelectorAll('button')].find(node => node.textContent.trim() === text)
async function click(text) {
  const target = button(text)
  expect(target).toBeTruthy()
  await act(async () => target.click())
}
async function type(text) {
  const field = host.querySelector('textarea')
  const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
  await act(async () => {
    set.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const analysisDisclosure = { version: 1, provider: 'OpenAI', text: 'A OpenAI recebe o período e os totais de treino.' }
const analysisAccount = overrides => account({ progressAnalysis: { disclosure: analysisDisclosure }, ...overrides })
const analysisSearch = '?period=month&start=2026-11-01&timeZone=America%2FSao_Paulo'
const analysisFacts = {
  period: 'month', from: '2026-11-01', through: '2026-11-30', activeDays: 4, sessions: 5, recordedMinutes: 72,
  comparison: { days: 30, current: { from: '2026-11-01', to: '2026-11-30', sessions: 5 },
    previous: { from: '2026-10-01', to: '2026-10-30', sessions: 2 } },
}
const authorization = () => host.querySelector('.buddy-analysis-card input[type=checkbox]')
const authorizeAnalysis = () => act(async () => authorization().click())
const votes = () => [...host.querySelectorAll('.buddy-feedback')]
const voteButton = (index, text) => [...votes()[index].querySelectorAll('button')].find(node => node.textContent.trim() === text)
const vote = (index, text) => act(async () => { voteButton(index, text).click() })
const sentFeedback = () => mocks.api.mock.calls.filter(([endpoint]) => endpoint === '/api/buddy/feedback')
  .map(([, options]) => JSON.parse(options.body))

it.each([false, true])('can rate and remove a Buddy vote without credits or changes to other messages (mobile %s)', async mobile => {
  mocks.mobile = mobile
  const history = [
    answer({ requestId: 'older', question: 'Histórico anterior' }),
    answer({ requestId: 'eligible', question: 'Pergunta recente' }, { feedback: null }),
    answer({ requestId: 'analysis', question: 'Meu progresso' }, { feedback: 'not-useful', progressReport: analysisFacts }),
  ]
  mocks.api.mockResolvedValueOnce(account({ history, credits: 0, access: false }))
    .mockImplementation(async (_, { body }) => JSON.parse(body))
  await mount()
  expect(votes()).toHaveLength(2)
  expect(votes()[0].textContent).toContain('Esta resposta ajudou?')
  expect(voteButton(0, 'Sim').getAttribute('aria-pressed')).toBe('false')
  await vote(0, 'Sim')
  expect(mocks.api.mock.calls[1]).toEqual(['/api/buddy/feedback', { method: 'PUT', timeout: 10_000, body: '{"requestId":"eligible","rating":"useful"}' }])
  expect(voteButton(0, 'Sim').getAttribute('aria-pressed')).toBe('true')
  expect(voteButton(1, 'Não').getAttribute('aria-pressed')).toBe('true')
  expect(votes()[0].querySelector('[role=status]').textContent).toBe('Avaliação salva.')

  await vote(1, 'Sim')
  await vote(0, 'Sim')
  expect(sentFeedback()).toEqual([{ requestId: 'eligible', rating: 'useful' }, { requestId: 'analysis', rating: 'useful' },
    { requestId: 'eligible', rating: null }])
  expect(voteButton(0, 'Sim').getAttribute('aria-pressed')).toBe('false')
  expect(voteButton(1, 'Sim').getAttribute('aria-pressed')).toBe('true')
  expect(votes()[0].querySelector('[role=status]').textContent).toBe('Avaliação retirada.')
  expect(host.textContent).toContain('0 créditos')
  expect(host.textContent).toContain('Histórico anterior')
  expect(sendCalls()).toEqual([])
})

it('prevents concurrent rating and preserves the existing vote if the request fails or expires', async () => {
  const history = [answer({ requestId: 'rated', question: 'Pergunta avaliada' }, { feedback: 'useful' })]
  let fail
  mocks.api.mockResolvedValueOnce(account({ history })).mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    .mockRejectedValueOnce(apiError('feedback-not-found', 404))
  await mount()
  await vote(0, 'Não')
  expect(votes()[0].querySelector('[role=group]').getAttribute('aria-busy')).toBe('true')
  expect(voteButton(0, 'Sim').disabled).toBe(true)
  expect(voteButton(0, 'Não').disabled).toBe(true)
  await vote(0, 'Sim')
  expect(sentFeedback()).toHaveLength(1)

  await act(async () => { fail(new Error('rede indisponível')) })
  expect(votes()[0].querySelector('[role=alert]').textContent).toContain('Não foi possível salvar a avaliação')
  expect(voteButton(0, 'Sim').getAttribute('aria-pressed')).toBe('true')
  await vote(0, 'Não')
  expect(votes()[0].querySelector('[role=alert]').textContent).toContain('já não pode ser avaliada')
  expect(voteButton(0, 'Sim').getAttribute('aria-pressed')).toBe('true')
  expect(host.textContent).toContain('2 créditos')
})

it('discards a late vote when the chat moves to another server or account', async () => {
  const history = [answer({ requestId: 'fixture', question: 'Pergunta original' }, { feedback: null })]
  let resolve
  mocks.api.mockResolvedValueOnce(account({ history })).mockReturnValueOnce(new Promise(done => { resolve = done }))
    .mockResolvedValueOnce(account({ history: [{ ...history[0], question: 'Pergunta no segundo servidor' }] }))
    .mockResolvedValueOnce(account({ history: [] }))
  await mount()
  await vote(0, 'Sim')
  mocks.server = 'https://other.test'
  await mount()
  await act(async () => { resolve({ requestId: 'fixture', rating: 'useful' }) })
  expect(host.textContent).toContain('Pergunta no segundo servidor')
  expect(host.textContent).not.toContain('Pergunta original')
  expect(voteButton(0, 'Sim').getAttribute('aria-pressed')).toBe('false')
  expect(host.textContent).not.toContain('Avaliação salva.')

  mocks.user = { id: 'second-account' }
  await mount()
  expect(votes()).toHaveLength(0)
})

it('opens the selected period without sending and asks for both authorizations before charging the chosen balance', async () => {
  mocks.search = analysisSearch
  mocks.locationState = { fundingSource: 'trainer' }
  const fundingOptions = [
    { source: 'individual', credits: 2, expiresAt: null },
    { source: 'trainer', credits: 5, fundingKey: 'trainer-key', expiresAt: Date.now() + 60_000 },
  ]
  const configured = analysisAccount({ fundingOptions })
  mocks.api.mockResolvedValueOnce({ ...configured, consent: false }).mockResolvedValueOnce(configured)
    .mockImplementationOnce(async (_, options) => ({ credits: 4,
      message: answer(JSON.parse(options.body), { question: 'Interpretar o progresso', progressReport: analysisFacts }) }))
  await mount()
  expect(host.textContent).toContain(analysisDisclosure.text)
  expect(host.querySelector('.buddy-analysis-card').textContent).toContain('1 crédito')
  expect(host.querySelector('.buddy-analysis-card').textContent).toContain('Personal')
  expect(authorization()).toBeNull()
  expect(button('Enviar análise').disabled).toBe(true)
  expect(sendCalls()).toEqual([])
  await click('Aceito e quero conversar')
  expect(sendCalls()).toEqual([])
  expect(authorization().checked).toBe(false)
  expect(button('Enviar análise').disabled).toBe(true)
  await authorizeAnalysis()
  await click('Enviar análise')
  const [request] = sendCalls()
  expect(request).toEqual({ requestId: expect.any(String), funding: 'trainer', fundingKey: 'trainer-key',
    progressReport: { period: 'month', start: '2026-11-01', timeZone: 'America/Sao_Paulo', accepted: true, version: 1 } })
  expect(authorization().checked).toBe(false)
  const facts = host.querySelector('[aria-label="Dados usados na análise"]')
  expect([...facts.querySelectorAll('dd')].map(node => node.textContent)).toEqual(['4', '5', expect.stringMatching(/1.*12/)])
  expect(facts.textContent).toContain('5 sessões')
  expect(facts.textContent).toContain('2 sessões')
  await click('Ver período na Central')
  expect(mocks.nav).toHaveBeenLastCalledWith('/central?period=month&start=2026-11-01&analysis=1')
})

it('retries an uncertain paid analysis with the same payload and asks for a fresh approval after a disclosure update', async () => {
  mocks.search = analysisSearch
  const updated = { ...analysisDisclosure, version: 2, text: 'Aviso atualizado da análise.' }
  mocks.api.mockResolvedValueOnce(analysisAccount()).mockRejectedValueOnce(new TypeError('offline'))
    .mockRejectedValueOnce(apiError('progress-report-consent-changed', 409, { disclosure: updated }))
    .mockImplementationOnce(async (_, options) => ({ credits: 1,
      message: answer(JSON.parse(options.body), { progressReport: analysisFacts }) }))
  await mount()
  await authorizeAnalysis()
  await click('Enviar análise')
  expect(host.querySelector('textarea')).toBeNull()
  await click('Tentar a mesma análise')
  expect(sendCalls()[1]).toEqual(sendCalls()[0])
  expect(host.textContent).toContain(updated.text)
  expect(authorization().checked).toBe(false)
  expect(button('Enviar análise').disabled).toBe(true)
  await authorizeAnalysis()
  await click('Enviar análise')
  expect(sendCalls()[2].requestId).not.toBe(sendCalls()[0].requestId)
  expect(sendCalls()[2].progressReport.version).toBe(2)
})

it('keeps regular chat available when the report plan or period is unavailable', async () => {
  mocks.search = analysisSearch
  mocks.api.mockResolvedValueOnce(account()).mockResolvedValueOnce(analysisAccount())
  await mount()
  expect(host.querySelector('.buddy-analysis-card')).toBeNull()
  expect(host.querySelector('textarea')).toBeTruthy()
  mocks.search = '?period=month&start=2026-02-29&timeZone=UTC'
  await click('Atualizar conversa')
  expect(host.querySelector('.buddy-analysis-card')).toBeNull()
  expect(host.querySelector('textarea')).toBeTruthy()
  expect(sendCalls()).toEqual([])
})

it('presents the current disclosure and asks for explicit consent before showing the composer', async () => {
  const disclosure = { version: 8, text: 'Aviso atualizado da OpenAI.' }
  mocks.api.mockResolvedValueOnce(account({ consent: false }))
    .mockRejectedValueOnce(apiError('consent-changed', 409, { disclosure }))
    .mockResolvedValueOnce(account({ disclosure }))
  await mount()
  expect(host.textContent).toContain('A pergunta é enviada à OpenAI.')
  expect(host.querySelector('textarea')).toBeNull()
  expect(mocks.api.mock.calls).toHaveLength(1)
  await click('Aceito e quero conversar')
  expect(mocks.api.mock.calls[1]).toEqual(['/api/buddy/consent', { method: 'POST', body: '{"accepted":true,"version":7}' }])
  expect(host.textContent).toContain(disclosure.text)
  expect(host.querySelector('textarea')).toBeNull()
  await click('Aceito e quero conversar')
  expect(mocks.api.mock.calls[2][1].body).toBe('{"accepted":true,"version":8}')
  expect(host.querySelector('textarea')).toBeTruthy()
  expect(host.textContent).toContain('2 créditos')
})

it('requires a separate, current authorization for workout progress and labels the turns that included it', async () => {
  const previous = account().disclosure
  const disclosure = { version: 2, text: 'A contagem e a meta semanal podem ser enviadas à OpenAI.' }
  const updated = { ...disclosure, version: 3, text: 'Confira o novo aviso para o uso da meta semanal.' }
  const personalization = { enabled: false, disclosure }
  mocks.api.mockResolvedValueOnce(account({ consent: false, personalization }))
    .mockResolvedValueOnce(account({ personalization }))
    .mockRejectedValueOnce(apiError('personalization-changed', 409, { disclosure: updated }))
    .mockResolvedValueOnce(account({ personalization: { enabled: true, disclosure: updated } }))
    .mockImplementationOnce(async (_, options) => ({ credits: 1, message: answer(JSON.parse(options.body), { usedTrainingProgress: true }) }))
    .mockImplementationOnce(async () => account({ credits: 1, personalization: { enabled: false, disclosure: updated },
      history: [answer(sendCalls()[0], { usedTrainingProgress: true })] }))
  await mount()
  expect(host.textContent).toContain(previous.text)
  expect(button('Autorizar uso do progresso')).toBeUndefined()
  await click('Aceito e quero conversar')
  expect(host.textContent).toContain(disclosure.text)
  expect(mocks.api.mock.calls).toHaveLength(2)
  await click('Autorizar uso do progresso')
  expect(mocks.api.mock.calls[2]).toEqual(['/api/buddy/personalization', { method: 'POST', body: '{"accepted":true,"version":2}' }])
  expect(host.textContent).toContain(updated.text)
  expect(host.querySelector('textarea')).toBeTruthy()
  await click('Autorizar uso do progresso')
  expect(mocks.api.mock.calls[3][1].body).toBe('{"accepted":true,"version":3}')
  await type('O que posso fazer no próximo treino?')
  await click('Enviar mensagem')
  expect(host.querySelector('[role=log]').textContent).toContain('Progresso de treino incluído no envio.')
  expect(sendCalls()[0]).not.toHaveProperty('trainingProgress')
  await click('Desativar uso do progresso')
  expect(mocks.api.mock.calls[5]).toEqual(['/api/buddy/personalization', { method: 'POST', body: '{"accepted":false}' }])
  expect(button('Autorizar uso do progresso')).toBeTruthy()
  expect(host.querySelector('textarea')).toBeTruthy()
  expect(host.querySelector('[role=log]').textContent).toContain('Progresso de treino incluído no envio.')
})

it('lets a user disable progress while a reply is running and retains the request ID until cancellation is confirmed', async () => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const disclosure = { version: 1, text: 'Autorize o uso da sua meta de treino.' }
  const progress = { enabled: true, disclosure }
  mocks.api.mockResolvedValueOnce(account({ personalization: progress })).mockReturnValueOnce(pending)
    .mockResolvedValueOnce(account({ personalization: { ...progress, enabled: false } }))
    .mockRejectedValueOnce(apiError('cancelled', 409))
  await mount()
  await type('Como ajustar meu ritmo?')
  await click('Enviar mensagem')
  await click('Desativar uso do progresso')
  await act(async () => finish({ message: answer(sendCalls()[0], { usedTrainingProgress: true }), credits: 1 }))
  expect(host.querySelector('[role=log]')).toBeNull()
  expect(host.querySelector('textarea').value).toBe('Como ajustar meu ritmo?')
  await click('Tentar a mesma mensagem')
  expect(sendCalls()[1]).toEqual(sendCalls()[0])
  expect(host.querySelector('textarea').readOnly).toBe(false)
  expect(host.querySelector('[role=alert]').textContent).toContain('Nenhum crédito foi usado')
})

it('reuses the ID after an unknown timeout and starts a new ID after a definitive failure', async () => {
  mocks.api.mockResolvedValueOnce(account())
    .mockRejectedValueOnce(Object.assign(new Error('transport timeout'), { code: 'timeout' }))
    .mockRejectedValueOnce(apiError('timeout', 504, { credits: 2 }))
    .mockImplementationOnce(async (_, options) => ({
      credits: 1,
      message: answer(JSON.parse(options.body), { sources: [
        { title: 'Guia', url: 'https://www.who.int/guide' },
        { title: 'Insegura', url: 'http://www.who.int/guide' },
        { title: 'Código', url: 'javascript:alert(1)' },
        { title: 'Com senha', url: 'https://user:pass@example.com/' }
      ] })
    }))
  await mount()
  await type('Como começar?')
  await click('Enviar mensagem')
  expect(host.querySelector('[role=alert]').textContent).toContain('confirmar o envio')
  expect(host.querySelector('textarea').readOnly).toBe(true)
  await click('Tentar a mesma mensagem')
  expect(host.querySelector('[role=alert]').textContent).toContain('Nenhum crédito foi usado')
  expect(host.querySelector('textarea').readOnly).toBe(false)
  await click('Enviar mensagem')

  const [first, retry, next] = sendCalls()
  expect(first.requestId).toMatch(/^\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(retry).toEqual(first)
  expect(next.requestId).not.toBe(first.requestId)
  expect(host.textContent).toContain('1 crédito')
  expect(host.textContent).toContain('Comece devagar.')
  const links = [...host.querySelectorAll('a')]
  expect(links.map(link => link.getAttribute('href'))).toEqual(['https://www.who.int/guide'])
  expect(links[0].rel).toContain('noreferrer')
  expect(host.querySelector('textarea').value).toBe('')
})

it('recovers a response saved on the server after a lost connection without sending again', async () => {
  mocks.api.mockResolvedValueOnce(account()).mockRejectedValueOnce(new TypeError('offline'))
  await mount()
  await type('Como começar?')
  await click('Enviar mensagem')
  const [request] = sendCalls()
  mocks.api.mockResolvedValueOnce(account({ credits: 1, history: [answer(request)] }))
  await click('Atualizar conversa')
  expect(sendCalls()).toHaveLength(1)
  expect(host.textContent).toContain('Resposta recuperada no histórico.')
  expect(host.querySelector('textarea').value).toBe('')
  expect(button('Tentar a mesma mensagem')).toBeUndefined()
})

it('allows revocation during an in-flight response and confirms history deletion separately', async () => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const history = [answer({ requestId: 'previous', question: 'Pergunta de outro dia' })]
  mocks.api.mockResolvedValueOnce(account({ history })).mockReturnValueOnce(pending)
    .mockResolvedValueOnce(account({ history, consent: false })).mockResolvedValueOnce(account({ consent: false }))
  await mount()
  await type('E hoje?')
  await click('Enviar mensagem')
  expect(host.querySelector('[role=status]').textContent).toContain('preparando')
  await click('Revogar permissão')
  expect(mocks.api.mock.calls[2]).toEqual(['/api/buddy/consent', { method: 'POST', body: '{"accepted":false}' }])
  await act(async () => finish({ message: answer(sendCalls()[0]), credits: 1 }))
  expect(host.querySelector('textarea')).toBeNull()
  expect(host.textContent).not.toContain('E hoje?')
  expect(host.textContent).toContain('Pergunta de outro dia')
  await click('Apagar histórico')
  expect(mocks.api.mock.calls).toHaveLength(3)
  expect(mocks.confirm).toHaveBeenCalledOnce()
  expect(mocks.confirm.mock.calls[0][0].message).toContain('perguntas, respostas e avaliações')
  await act(async () => { mocks.confirm.mock.calls[0][0].onConfirm() })
  expect(mocks.api.mock.calls[3]).toEqual(['/api/buddy/history', { method: 'DELETE' }])
  expect(host.querySelector('[role=log]')).toBeNull()
  expect(host.textContent).toContain('Histórico apagado.')
})

it('keeps access and credit restrictions visible and hides the composer', async () => {
  mocks.api.mockResolvedValueOnce(account({ access: false, plan: 'none' })).mockResolvedValueOnce(account({ credits: 0 }))
  await mount()
  expect(host.textContent).toContain('Seu plano atual não inclui acesso ao chat.')
  expect(host.querySelector('textarea')).toBeNull()
  await click('Atualizar conversa')
  expect(host.textContent).toContain('Seus créditos acabaram.')
  expect(host.querySelector('textarea')).toBeNull()
  expect(sendCalls()).toEqual([])
})

it('shows funding choices and sends using only the selected source and its current cycle key', async () => {
  const options = [
    { source: 'individual', credits: 2, expiresAt: null },
    { source: 'trainer', credits: 5, fundingKey: 'trainer-key', expiresAt: Date.now() + 60_000 },
    { source: 'group', credits: 4, fundingKey: 'group-key', expiresAt: Date.now() + 60_000 }
  ]
  const initial = account({ fundingOptions: options })
  mocks.api.mockResolvedValueOnce(initial)
    .mockImplementationOnce(async (_, request) => ({ credits: 3, fundingOptions: options.map(item =>
      item.source === 'group' ? { ...item, credits: 3 } : item), message: answer(JSON.parse(request.body)) }))
    .mockResolvedValueOnce(account({ fundingOptions: options.slice(0, 2), history: [] }))
  await mount()
  const select = host.querySelector('select')
  expect(select.value).toBe('individual')
  expect(host.textContent).toContain('O ciclo atual do grupo vai até')
  await act(async () => {
    select.value = 'group'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await type('Quero treinar hoje.')
  await click('Enviar mensagem')
  expect(sendCalls()[0]).toMatchObject({ funding: 'group', fundingKey: 'group-key' })
  expect(host.querySelector('[aria-label="Plano e créditos"] strong').textContent).toBe('3 créditos')
  await click('Sair do grupo')
  expect(mocks.confirm.mock.calls[0][0].title).toBe('Sair do grupo de amigos?')
  await act(async () => { await mocks.confirm.mock.calls[0][0].onConfirm() })
  expect(mocks.api.mock.calls.at(-1)).toEqual(['/api/buddy/friends/leave', { method: 'POST', body: '{"fundingKey":"group-key"}' }])
  expect(select.value).toBe('individual')
  expect(button('Sair do grupo')).toBeUndefined()
})

it('shows only the selected shared balance and opens the checkout intent without a key in the URL', async () => {
  mocks.locationState = { fundingSource: 'group' }
  mocks.api.mockResolvedValueOnce(account({ topupSources: ['group', 'trainer'], topups: { available: 999, canBuy: false },
    fundingOptions: [
      { source: 'individual', credits: 1001, expiresAt: null },
      { source: 'group', fundingKey: 'private-group-key', expiresAt: Date.now() + 60000, credits: 7, monthlyCredits: 5, extraCredits: 2,
        members: [{ name: 'Outro participante', available: 40 }] },
      { source: 'trainer', fundingKey: 'private-trainer-key', expiresAt: Date.now() + 60000, credits: 4, monthlyCredits: 1, extraCredits: 3 },
    ] }))
  await mount()
  const select = host.querySelector('select')
  expect(select.value).toBe('group')
  expect(host.textContent).toContain('5 créditos da franquia mensal · 2 créditos de recargas avulsas.')
  expect(host.textContent).not.toContain('999 créditos')
  expect(host.textContent).not.toContain('Outro participante')
  await click('Recargas de teste')
  expect(mocks.nav).toHaveBeenLastCalledWith('/buddy/credits?saldo=group')
  await act(async () => { select.value = 'trainer'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(host.textContent).toContain('1 crédito da franquia mensal · 3 créditos de recargas avulsas.')
  expect(host.textContent).not.toContain('5 créditos da franquia mensal')
  await click('Recargas de teste')
  expect(mocks.nav).toHaveBeenLastCalledWith('/buddy/credits?saldo=trainer')
})

it('distinguishes a member’s spending balance from permission to buy for that source', async () => {
  mocks.api.mockResolvedValueOnce(account({ topupSources: [], topups: { available: 0, canBuy: true },
    fundingOptions: [{ source: 'group', credits: 4, monthlyCredits: 2, extraCredits: 2, expiresAt: Date.now() + 60000 }] }))
  await mount()
  expect(host.textContent).toContain('2 créditos da franquia mensal · 2 créditos de recargas avulsas.')
  expect(button('Recargas de teste')).toBeUndefined()
  expect(button('Escolher saldo para recarregar')).toBeUndefined()
  expect(button('Gerenciar cotas de créditos')).toBeUndefined()
})

it('offers a group owner a checkout even without an available balance for their own chat', async () => {
  mocks.api.mockResolvedValueOnce(account({ access: false, credits: 0, topupSources: ['group'], fundingOptions: [], friendGroupOwner: true }))
  await mount()
  expect(host.querySelector('textarea')).toBeNull()
  await click('Escolher saldo para recarregar')
  expect(mocks.nav).toHaveBeenCalledExactlyOnceWith('/buddy/credits')
  expect(button('Gerenciar cotas de créditos')).toBeTruthy()
})

it('lets the buyer return to a payment under review after losing all eligible destinations', async () => {
  mocks.api.mockResolvedValueOnce(account({ enabled: false, access: false, credits: 0, fundingOptions: [], topupReviewPending: true }))
  await mount()
  expect(button('Escolher saldo para recarregar')).toBeUndefined()
  await click('Consultar recargas em análise')
  expect(mocks.nav).toHaveBeenCalledExactlyOnceWith('/buddy/credits')
})

it('opens a saved top-up without offering a new checkout during a pause', async () => {
  mocks.api.mockResolvedValueOnce(account({ access: false, credits: 0, fundingOptions: [], topupOrderAvailable: true }))
  await mount()
  expect(button('Recargas de teste')).toBeUndefined()
  expect(button('Escolher saldo para recarregar')).toBeUndefined()
  await click('Consultar recargas')
  expect(mocks.nav).toHaveBeenCalledExactlyOnceWith('/buddy/credits')
})

it('keeps the old individual checkout and explains a stored balance when individual access lapses', async () => {
  mocks.api.mockResolvedValueOnce(account({ topups: { available: 10, canBuy: true } }))
    .mockResolvedValueOnce(account({ access: false, credits: 0, topups: { available: 10, canBuy: false }, fundingOptions: [] }))
  await mount()
  expect(host.textContent).toContain('10 créditos no saldo de recargas individuais.')
  await click('Recargas de teste')
  expect(mocks.nav).toHaveBeenCalledExactlyOnceWith('/buddy/credits?saldo=individual')
  await click('Atualizar conversa')
  expect(host.textContent).toContain('10 créditos de recargas individuais guardados')
  expect(button('Recargas de teste')).toBeUndefined()
})
