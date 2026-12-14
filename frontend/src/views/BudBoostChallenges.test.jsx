// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigationType } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../components/CommunityRules.jsx', () => ({ publishWithRules: publish => publish(() => {}), CommunityRulesButton: () => null }))

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ api: vi.fn(), apiBlob: vi.fn(), prepare: vi.fn(), confirm: vi.fn(), user: null, workouts: [], remote: null,
  ready: false, sync: null }))
vi.mock('../lib/api.js', () => ({ api: mocks.api, apiBlob: mocks.apiBlob, appBase: () => '/', remoteAuth: () => mocks.remote }))
vi.mock('../lib/challenge-photo.js', () => ({ prepareChallengePhoto: mocks.prepare }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: mocks.confirm }))
vi.mock('../store/useStore.js', () => {
  const getState = () => ({ user: mocks.user, ready: mocks.ready, sync: mocks.sync, S: { workouts: mocks.workouts } })
  return { useStore: Object.assign(selector => selector(getState()), { getState }) }
})

const { default: BudBoostChallenges } = await import('./BudBoostChallenges.jsx')
const group = {
  id: 'challenge-id', title: 'Sete dias em movimento', rules: 'Uma atividade por dia.', organizer: { id: 'orga', name: 'Lia' },
  startDate: '2026-12-04', endDate: '2026-12-10', timeZone: 'America/Belem', today: '2026-12-04',
  memberCount: 2, phase: 'open', isOrganizer: false,
}
const limits = { photoBytes: 1048576, maxDimension: 1024, maxDays: 90, maxMembers: 100, maxTeams: 10, maxTeamNameLength: 48 }
const member = { id: 'member', name: 'Ana' }
const entry = { id: 'check-in', user: member, day: group.today, status: 'pending', shareWithGroup: false }
const detailPath = '/api/challenges/detail?id=' + group.id
const checkinPath = '/api/challenges/checkin'
const teamsPath = '/api/challenges/teams'
const coral = { id: 'coral', name: 'Coral' }
const blue = { id: 'blue', name: 'Azul-marinho' }

let host, root, details
const render = url => act(async () => {
  root.render(<MemoryRouter initialEntries={[url]}><BudBoostChallenges /></MemoryRouter>)
})
const button = text => [...host.querySelectorAll('button')].find(el => el.textContent.trim() === text)
const click = text => act(async () => button(text).click())
const submit = form => act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
const sent = url => mocks.api.mock.calls.filter(([path, opts]) => path === url && opts?.body).map(([, opts]) => JSON.parse(opts.body))
const changeInput = (field, value) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
})
const changeSelect = (field, value) => act(async () => {
  field.value = value
  field.dispatchEvent(new Event('change', { bubbles: true }))
})
const fieldByLabel = text => [...host.querySelectorAll('label')].find(label => label.firstElementChild?.textContent === text)?.querySelector('input, select')

beforeEach(() => {
  vi.resetAllMocks()
  mocks.user = member
  mocks.workouts = []
  mocks.remote = null
  mocks.ready = true
  mocks.sync = { server: location.origin }
  details = { challenge: group, checkins: [], ranking: [], nextOffset: null }
  mocks.api.mockImplementation(async (url, opts) => {
    if (url === '/api/challenges' && !opts) return { challenges: [group], limits }
    if (url === '/api/challenges' || url === '/api/challenges/preview' || url === '/api/challenges/join') return { challenge: details.challenge }
    if (url === detailPath) return details
    if (url.startsWith('/api/challenges/achievements?')) throw Object.assign(new Error('Não encontrado'), { status: 404 })
    return { ok: true }
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('abertura de push do desafio', () => {
  const endpoint = '/api/challenges/alerts/open'
  const receipt = 'A'.repeat(43)
  const query = `/desafios?id=${group.id}&aba=avisos`

  function RouteProbe() {
    const route = useLocation()
    const navigation = useNavigationType()
    return <span hidden data-route={route.pathname + route.search} data-navigation={navigation} />
  }
  const route = () => host.querySelector('[data-route]').dataset
  const open = url => act(async () => {
    root.render(<React.StrictMode><MemoryRouter initialEntries={[url]}>
      <BudBoostChallenges /><RouteProbe />
    </MemoryRouter></React.StrictMode>)
  })
  const allowAlerts = () => {
    details = { ...details, activityAlerts: true }
    const request = mocks.api.getMockImplementation()
    mocks.api.mockImplementation(async (url, opts) => url.startsWith(`/api/challenges/alerts?id=${group.id}`)
      ? { delivery: 'off', items: [], achievements: [] }
      : request(url, opts))
  }

  it('waits for the account after login, replaces the fragment and confirms exactly once', async () => {
    allowAlerts()
    const destination = `${query}&recibo=${receipt}`
    mocks.user = null
    await open(destination)
    expect(route().route).toBe(destination)
    expect(sent(endpoint)).toEqual([])

    mocks.user = member
    mocks.ready = false
    await open(destination)
    expect(sent(endpoint)).toEqual([])
    expect(route().route).toBe(destination)

    mocks.ready = true
    mocks.sync = { server: location.origin, auth: true }
    await open(destination)
    expect(sent(endpoint)).toEqual([])
    expect(route().route).toBe(destination)

    mocks.sync = { server: location.origin }
    await open(destination)
    expect(sent(endpoint)).toEqual([{ id: group.id, receipt }])
    expect(mocks.api).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: 'POST', redirect: 'error' }))
    expect(route().route).toBe(query)
    expect(route().navigation).toBe('REPLACE')
    expect(button('Avisos').getAttribute('aria-pressed')).toBe('true')
    expect(mocks.api.mock.calls.every(([path]) => !path.includes(receipt))).toBe(true)
    await open(destination)
    expect(sent(endpoint)).toHaveLength(1)
  })

  it('keeps the requested weekly Activity when the receipt is refused', async () => {
    const request = mocks.api.getMockImplementation()
    mocks.api.mockImplementation((url, opts) => url === endpoint
      ? Promise.reject(Object.assign(new Error('Recibo indisponível'), { status: 403 })) : request(url, opts))
    const activity = `/desafios?id=${group.id}&aba=atividade&semana=2026-11-30`
    await open(`${activity}&recibo=${receipt}`)
    expect(sent(endpoint)).toEqual([{ id: group.id, receipt }])
    expect(route().route).toBe(activity)
    expect(button('Atividade').getAttribute('aria-pressed')).toBe('true')
    expect(host.textContent).not.toContain('Recibo indisponível')
  })

  it.each([['legacy', ''], ['malformed', '&recibo=invalid'], ['duplicate', `&recibo=${receipt}&recibo=${receipt}`],
    ['paired server', `&recibo=${receipt}`], ['server mismatch', `&recibo=${receipt}`]])('keeps Avisos and skips receipts from a %s link', async (kind, suffix) => {
    allowAlerts()
    if (kind === 'paired server') mocks.remote = { base: 'https://other.example/' }
    if (kind === 'server mismatch') mocks.sync = { server: 'https://other.example' }
    await open(query + suffix)
    expect(sent(endpoint)).toEqual([])
    expect(route().route).toBe(query)
    expect(button('Avisos').getAttribute('aria-pressed')).toBe('true')
  })
})

describe('desafios em grupo', () => {
  it('só consulta um convite se a pessoa estiver autenticada', async () => {
    mocks.user = null
    await render('/desafios?convite=exemplo')
    expect(host.textContent).toContain('Entre na sua conta BudBoost')
    expect(mocks.api).not.toHaveBeenCalled()
    expect(mocks.apiBlob).not.toHaveBeenCalled()
  })

  it('exibe o regulamento do convite e aguarda a confirmação da adesão', async () => {
    await render('/desafios?convite=exemplo')
    expect(host.textContent).toContain(group.rules)
    expect(sent('/api/challenges/preview')).toEqual([{ code: 'exemplo' }])
    expect(sent('/api/challenges/join')).toEqual([])
    await click('Participar do desafio')
    expect(sent('/api/challenges/join')).toEqual([{ code: 'exemplo' }])
    expect(host.querySelector('h1').textContent).toBe(group.title)
    expect(host.querySelector('progress[aria-label="Período do desafio"]')).toBeTruthy()
  })

  it('limita a meta individual pela duração e pela meta coletiva e envia os dois valores como inteiros', async () => {
    await render('/desafios')
    await click('Novo desafio')
    const input = host.querySelector('[name="collectiveGoalDays"]')
    const form = input.form
    expect(Number(input.max)).toBe(limits.maxMembers)
    expect(form.elements.namedItem('individualGoalDays')).toBeNull()
    await changeInput(form.elements.namedItem('startDate'), '2026-12-04')
    await changeInput(form.elements.namedItem('endDate'), '2026-12-10')
    expect(Number(input.max)).toBe(7 * limits.maxMembers)
    await changeInput(input, '3')
    const individual = form.elements.namedItem('individualGoalDays')
    expect(Number(individual.max)).toBe(3)
    await changeInput(input, '17')
    expect(Number(individual.max)).toBe(7)
    form.elements.namedItem('title').value = group.title
    form.elements.namedItem('rules').value = group.rules
    individual.value = '5'
    await submit(form)
    expect(sent('/api/challenges')).toEqual([expect.objectContaining({
      startDate: '2026-12-04', endDate: '2026-12-10', collectiveGoalDays: 17, individualGoalDays: 5,
    })])
  })

  it('envia o desafio sem o campo da meta quando o formulário fica em branco', async () => {
    await render('/desafios')
    await click('Novo desafio')
    const form = host.querySelector('[name="collectiveGoalDays"]').form
    form.elements.namedItem('title').value = group.title
    form.elements.namedItem('rules').value = group.rules
    await submit(form)
    expect(sent('/api/challenges')[0]).not.toHaveProperty('collectiveGoalDays')
    expect(sent('/api/challenges')[0]).not.toHaveProperty('individualGoalDays')
    expect(sent('/api/challenges')[0]).not.toHaveProperty('teamNames')
  })

  it('permite criar um desafio privado com duas equipes', async () => {
    await render('/desafios')
    await click('Novo desafio')
    const toggle = [...host.querySelectorAll('label')].find(label => label.textContent === 'Desafio entre equipes').querySelector('input')
    expect(toggle.checked).toBe(false)
    await act(async () => toggle.click())
    const first = fieldByLabel('Nome da primeira equipe')
    expect(first.required).toBe(true)
    expect(first.maxLength).toBe(limits.maxTeamNameLength)
    const form = first.form
    form.elements.namedItem('title').value = group.title
    form.elements.namedItem('rules').value = group.rules
    first.value = coral.name
    fieldByLabel('Nome da segunda equipe').value = blue.name
    await submit(form)
    expect(sent('/api/challenges')).toEqual([expect.objectContaining({ teamNames: [coral.name, blue.name] })])
    expect(sent('/api/challenges')[0]).not.toHaveProperty('firstTeam')
  })

  it('só mostra nomes, participantes e empate da classificação depois da adesão ao desafio', async () => {
    details = { ...details, challenge: { ...group, teamCount: 2 }, teamRanking: [
      { team: coral, members: [member], points: 2, rank: 1 },
      { team: blue, members: [], points: 2, rank: 1 },
    ], unassignedMembers: [group.organizer] }
    await render('/desafios?convite=exemplo')
    expect(host.textContent).toContain('Desafio entre 2 equipes')
    expect(host.textContent).not.toContain(coral.name)
    expect(host.textContent).not.toContain(blue.name)
    await click('Participar do desafio')
    await click('Ranking')
    expect(host.textContent).toContain('Ranking das equipes')
    expect(host.textContent).toContain('Ranking individual')
    expect(host.textContent).toContain('1º · Coral')
    expect(host.textContent).toContain('1º · Azul-marinho')
    expect(host.textContent).toContain('Sua equipe é Coral.')
    expect(host.textContent).toContain('A transferência vale para os envios seguintes.')
    expect(button('Gerenciar equipes')).toBeUndefined()
  })

  it('permite ao organizador criar, renomear, distribuir e remover equipes vazias', async () => {
    mocks.user = group.organizer
    details = { ...details, challenge: { ...group, isOrganizer: true, teamCount: 2 }, teamRanking: [
      { team: coral, members: [], points: 0, rank: 1 },
      { team: blue, members: [group.organizer], points: 0, rank: 1 },
    ], unassignedMembers: [member] }
    const request = mocks.api.getMockImplementation()
    const newId = 'orange'
    mocks.api.mockImplementation(async (url, opts) => {
      if (url !== teamsPath || opts.method !== 'PATCH') return request(url, opts)
      const { operation, teamId, name } = JSON.parse(opts.body)
      if (operation === 'create') details.teamRanking.push({ team: { id: newId, name }, members: [], points: 0, rank: 1 })
      if (operation === 'rename') details.teamRanking.find(row => row.team.id === teamId).team.name = name
      if (operation === 'assign') {
        details.unassignedMembers = teamId ? [] : [member]
        details.teamRanking.find(row => row.team.id === newId).members = teamId ? [member] : []
      }
      if (operation === 'remove') details.teamRanking = details.teamRanking.filter(row => row.team.id !== teamId)
      return { challenge: details.challenge }
    })
    await render('/desafios?id=' + group.id)
    await click('Ranking')
    await click('Gerenciar equipes')
    expect(button('Fechar gerenciamento').getAttribute('aria-expanded')).toBe('true')
    const createName = fieldByLabel('Nome da equipe')
    await changeInput(createName, 'Laranja')
    await submit(createName.form)
    expect(host.textContent).toContain('Equipe criada.')

    const editTeam = fieldByLabel('Equipe para editar')
    await changeSelect(editTeam, newId)
    const editName = fieldByLabel('Nome da equipe')
    await changeInput(editName, 'Laranja forte')
    await submit(editName.form)
    expect(host.textContent).toContain('Nome da equipe atualizado.')

    const participant = fieldByLabel('Participante')
    await changeSelect(participant, member.id)
    await changeSelect(fieldByLabel('Equipe do participante'), newId)
    await submit(participant.form)
    expect(host.textContent).toContain('Distribuição atualizada.')
    expect(fieldByLabel('Participante').textContent).toContain('Ana · Laranja forte')
    await changeSelect(fieldByLabel('Participante'), member.id)
    expect(fieldByLabel('Equipe do participante').value).toBe(newId)
    await changeSelect(fieldByLabel('Equipe do participante'), '')
    await submit(fieldByLabel('Participante').form)

    await changeSelect(fieldByLabel('Equipe para editar'), newId)
    await click('Remover equipe')
    expect(sent(teamsPath).at(-1)).toMatchObject({ operation: 'assign', teamId: null })
    await act(async () => mocks.confirm.mock.calls.at(-1)[0].onConfirm())
    expect(host.textContent).toContain('Equipe removida.')
    expect(sent(teamsPath)).toEqual([
      { id: group.id, operation: 'create', name: 'Laranja' },
      { id: group.id, operation: 'rename', teamId: newId, name: 'Laranja forte' },
      { id: group.id, operation: 'assign', userId: member.id, teamId: newId },
      { id: group.id, operation: 'assign', userId: member.id, teamId: null },
      { id: group.id, operation: 'remove', teamId: newId },
    ])
  })

  it('recarrega os pontos das equipes ao reverter uma aprovação e aprovar novamente', async () => {
    mocks.user = group.organizer
    details = { ...details, challenge: { ...group, isOrganizer: true, teamCount: 2 }, teamRanking: [
      { team: coral, members: [member], points: 1, rank: 1 },
      { team: blue, members: [group.organizer], points: 0, rank: 2 },
    ], unassignedMembers: [], checkins: [{ ...entry, status: 'approved' }] }
    const request = mocks.api.getMockImplementation()
    const review = '/api/challenges/review'
    mocks.api.mockImplementation(async (url, opts) => {
      if (url !== review) return request(url, opts)
      const { status, reason } = JSON.parse(opts.body)
      const approved = status === 'approved'
      details.checkins = [{ ...entry, status, reason }]
      details.teamRanking = [{ ...details.teamRanking[0], points: Number(approved) }, { ...details.teamRanking[1], rank: approved ? 2 : 1 }]
      return { checkin: details.checkins[0] }
    })
    await render('/desafios?id=' + group.id)
    await click('Reverter aprovação')
    const reason = host.querySelector('[name="reason"]')
    reason.value = 'O registro foi enviado por engano.'
    await submit(reason.form)
    await click('Ranking')
    expect(host.textContent).toContain('1º · Azul-marinho')
    await click('Atividade')
    await click('Aprovar novamente')
    await click('Ranking')
    expect(host.textContent).toContain('2º · Azul-marinho')
    expect(sent(review)).toEqual([
      { id: group.id, checkinId: entry.id, status: 'rejected', reason: reason.value },
      { id: group.id, checkinId: entry.id, status: 'approved' },
    ])
  })

  it('mostra a meta no convite e reserva o progresso para o painel dos participantes', async () => {
    details = { ...details, challenge: { ...group, collectiveGoalDays: 12, individualGoalDays: 3 },
      collectiveProgress: { completedDays: 4, reached: false }, individualProgress: { completedDays: 1, reached: false } }
    await render('/desafios?convite=exemplo')
    expect(host.textContent).toContain('Meta coletiva de 12 dias válidos')
    expect(host.textContent).toContain('Meta individual de 3 dias válidos por participante')
    expect(host.querySelector('progress')).toBeNull()
    await click('Participar do desafio')
    await click('Detalhes')
    expect(host.textContent).toContain('4 de 12 dias válidos')
    expect(host.querySelector('.card progress').getAttribute('value')).toBe('4')
    expect(host.querySelector('.card progress').getAttribute('max')).toBe('12')
    await click('Meu progresso')
    expect(host.textContent).toContain('1 de 3 dias válidos')
    expect(button('Editar meta individual')).toBeUndefined()
    details = { ...details, collectiveProgress: { completedDays: 12, reached: true }, individualProgress: { completedDays: 3, reached: true } }
    await click('Atualizar')
    expect(host.textContent).toContain('Você atingiu sua meta no desafio.')
    await click('Detalhes')
    expect(host.textContent).toContain('A turma atingiu a meta.')
    expect(host.querySelector('.card progress').getAttribute('value')).toBe('12')
  })

  it('permite ao organizador incluir e remover a meta individual de um desafio coletivo existente', async () => {
    mocks.user = group.organizer
    details = { ...details, challenge: { ...group, isOrganizer: true, collectiveGoalDays: 3 }, collectiveProgress: { completedDays: 1, reached: false } }
    const original = mocks.api.getMockImplementation()
    const endpoint = '/api/challenges/individual-goal'
    mocks.api.mockImplementation(async (url, options) => {
      if (url !== endpoint || options.method !== 'PATCH') return original(url, options)
      const { individualGoalDays } = JSON.parse(options.body)
      if (individualGoalDays === null) {
        const next = { ...details.challenge }
        delete next.individualGoalDays
        details = { ...details, challenge: next, individualProgress: undefined }
      } else {
        details = { ...details, challenge: { ...details.challenge, individualGoalDays }, individualProgress: { completedDays: 1, reached: false } }
      }
      return { challenge: details.challenge }
    })
    await render('/desafios?id=' + group.id)
    await click('Meu progresso')
    await click('Definir meta individual')
    const input = host.querySelector('[name="individualGoalDays"]')
    expect(Number(input.max)).toBe(3)
    input.value = '2'
    await submit(input.form)
    expect(sent(endpoint)).toEqual([{ id: group.id, individualGoalDays: 2 }])
    expect(host.textContent).toContain('Sua meta no desafio')
    expect(host.textContent).toContain('Meta individual salva.')
    await click('Editar meta individual')
    await click('Remover meta individual')
    expect(sent(endpoint).at(-1)).toEqual({ id: group.id, individualGoalDays: null })
    expect(host.textContent).toContain('Meta individual removida.')
    expect(button('Definir meta individual')).toBeTruthy()
  })

  it.each(['número', 'texto legado'])('vincula um treino salvo como %s no fuso do desafio e mantém a foto privada', async type => {
    const timestamp = iso => type === 'número' ? Date.parse(iso) : String(Date.parse(iso))
    const workout = { id: 'treino-1', name: 'Treino A', end: timestamp('2026-12-05T01:00:00Z'), d: '2026-12-05' }
    mocks.workouts = [workout, { id: 'treino-2', name: 'Treino B', end: timestamp('2026-12-05T04:00:00Z'), d: '2026-12-04' },
      { id: 'treino-3', name: 'Treino só com data', end: false, d: '2026-12-04' }]
    mocks.prepare.mockResolvedValue('fotoPNG')
    await render(`/desafios?id=${group.id}&treino=${workout.id}`)
    const form = host.querySelector('form')
    const linked = form.elements.namedItem('workout')
    expect(form.querySelector('[name="share"]').checked).toBe(false)
    expect(linked.value).toBe(workout.id)
    expect([...linked.options].map(option => option.value)).toEqual(['', workout.id, 'treino-3'])
    expect(form.elements.namedItem('perceivedEffort').value).toBe('')
    const file = new File(['imagem'], 'treino.jpg', { type: 'image/jpeg' })
    const files = new DataTransfer()
    files.items.add(file)
    form.querySelector('[name="photo"]').files = files.files
    await submit(form)
    expect(mocks.prepare).toHaveBeenCalledWith(file, limits)
    expect(sent(checkinPath)).toEqual([{ id: group.id, photo: 'fotoPNG', shareWithGroup: false, workoutId: workout.id }])
    expect(host.textContent).toContain('Check-in enviado para validação.')
  })

  it('envia somente a nota numérica escolhida, mantendo a ajuda privada mesmo ao compartilhar a foto', async () => {
    mocks.prepare.mockResolvedValue('fotoPNG')
    await render('/desafios?id=' + group.id)
    await click('Fazer check-in')
    const effort = host.querySelector('[name="perceivedEffort"]')
    expect(effort.labels[0].textContent).toBe('Esforço percebido (opcional)')
    expect(document.getElementById(effort.getAttribute('aria-describedby')).textContent).toMatch(/Só você vê a nota em Meu progresso/)
    expect([...effort.options].map(option => option.textContent)).toEqual([
      'Sem nota de esforço', '1 Muito leve', '2 Leve', '3 Moderado', '4 Intenso', '5 Muito intenso',
    ])
    const form = effort.form
    const files = new DataTransfer()
    files.items.add(new File(['imagem'], 'treino.jpg', { type: 'image/jpeg' }))
    form.elements.namedItem('photo').files = files.files
    await changeSelect(effort, '4')
    await act(async () => form.elements.namedItem('share').click())
    await submit(form)
    expect(sent(checkinPath)).toEqual([{ id: group.id, photo: 'fotoPNG', shareWithGroup: true, perceivedEffort: 4 }])
  })

  it('abre o formulário pelo resumo e mantém a foto privada por padrão', async () => {
    await render('/desafios?id=' + group.id)
    expect(host.querySelector('[name="photo"]')).toBeNull()
    await click('Fazer check-in')
    expect(host.querySelector('[name="photo"]')).toBeTruthy()
    expect(host.querySelector('[name="share"]').checked).toBe(false)
    expect(button('Fazer check-in').getAttribute('aria-expanded')).toBe('true')
  })

  it('mostra o mapa e as conquistas com os dias aprovados além da página do feed', async () => {
    const dates = ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']
    details = {
      ...details,
      challenge: { ...group, startDate: dates[0] },
      checkins: [{ ...entry, status: 'approved' }],
      ownApprovedDays: dates,
      ownApprovedActivity: dates.map((day, i) => ({ day, durationSeconds: i === 6 ? null : 6000 })),
      nextOffset: 30,
      groupStats: { approvedCheckins: 9, activeDays: 7, activeMembers: 2 },
    }
    await render('/desafios?id=' + group.id)
    await click('Meu progresso')
    const time = day => host.querySelector(`time[datetime="${day}"]`).parentElement
    expect(time('2026-12-04').dataset.level).toBe('untimed')
    expect(time('2026-12-03').dataset.level).toBe('long')
    await act(async () => time('2026-12-03').click())
    expect(host.querySelector('.challenge-calendar-note').textContent).toContain('1 h 40 min')
    await act(async () => host.querySelector('[aria-label="Mês anterior"]').click())
    expect(time('2026-11-30').dataset.level).toBe('long')
    const badge = title => [...host.querySelectorAll('.challenge-badges li')].find(el => el.textContent.startsWith(title))
    expect(badge('7 dias de treino').dataset.unlocked).toBe('true')
    expect(badge('10 horas de treino').dataset.unlocked).toBe('true')
    expect(badge('15 dias de treino').dataset.unlocked).toBe('false')
    expect(mocks.apiBlob).not.toHaveBeenCalled()
    await click('Detalhes')
    expect(host.textContent).toContain('Check-ins aprovados9')
    expect(host.textContent).toContain('Participantes ativos2')
  })

  it('alterna o mapa privado para os cinco níveis, separa ausência de nota e mantém métricas e selos', async () => {
    const approved = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07']
    details = { ...details, challenge: { ...group, startDate: approved[0], today: '2026-12-09' },
      ownApprovedDays: approved,
      ownApprovedActivity: [
        ...approved.slice(0, 5).map((day, i) => ({ day, durationSeconds: i === 4 ? null : 9000, perceivedEffort: i + 1 })),
        { day: approved[5], durationSeconds: 90 },
        { day: approved[6], durationSeconds: null, perceivedEffort: '3' },
        { day: '2026-12-08', durationSeconds: 9000, perceivedEffort: 5 },
      ],
    }
    await render('/desafios?id=' + group.id + '&aba=progresso')
    const grid = host.querySelector('.challenge-calendar-grid')
    const date = day => grid.querySelector(`time[datetime="${day}"]`)
    const cell = day => date(day).closest('button')
    const note = () => host.querySelector('.challenge-calendar-note').textContent
    const progress = () => host.querySelector('.challenge-calendar dl').textContent
    const badges = () => host.querySelector('.challenge-badges').textContent
    const previousProgress = progress()
    const previousBadges = badges()

    expect(button('Duração').getAttribute('aria-pressed')).toBe('true')
    expect(cell(approved[0]).dataset.level).toBe('long')
    expect(cell(approved[0]).getAttribute('aria-label')).toContain('2 h 30 min')
    expect(cell(approved[4]).dataset.level).toBe('untimed')
    expect(previousBadges).toContain('10 horas de treinoConquistado')

    await click('Esforço')
    expect(button('Esforço').getAttribute('aria-pressed')).toBe('true')
    const names = ['Muito leve', 'Leve', 'Moderado', 'Intenso', 'Muito intenso']
    for (const [index, name] of names.entries()) {
      const day = cell(approved[index])
      expect(day.dataset.level).toBe(`effort-${index + 1}`)
      expect(day.querySelector('.challenge-day-effort').textContent).toBe(String(index + 1))
      expect(day.getAttribute('aria-label')).toContain(`Esforço percebido ${index + 1} de 5, ${name}`)
    }
    expect(cell(approved[5]).dataset.level).toBe('unrated')
    expect(cell(approved[6]).dataset.level).toBe('unrated')
    expect(cell(approved[5]).getAttribute('aria-label')).toContain('Check-in aprovado sem nota de esforço')
    expect(cell('2026-12-08')).toBeNull()
    expect(date('2026-12-08').getAttribute('aria-label')).toContain('Sem check-in aprovado')
    const legend = host.querySelector('[aria-label="Legenda de esforço percebido"]')
    expect(legend.textContent).toContain('Aprovado sem nota')
    expect(legend.textContent).toContain('Sem check-in aprovado')
    expect(progress()).toBe(previousProgress)
    expect(badges()).toBe(previousBadges)
    expect(mocks.apiBlob).not.toHaveBeenCalled()

    const lastRated = cell(approved[4])
    lastRated.focus()
    expect(document.activeElement).toBe(lastRated)
    await act(async () => lastRated.click())
    expect(note()).toContain('Esforço percebido 5 de 5, Muito intenso')
    await act(async () => cell(approved[5]).click())
    expect(note()).toContain('Check-in aprovado sem nota de esforço')
    await click('Duração')
    expect(note()).toContain('1 min')
    expect(note()).not.toContain('esforço')
  })

  it('preserva o estado do próprio check-in quando ele está fora da primeira página', async () => {
    details = { ...details, ownTodayStatus: 'pending', nextOffset: 30 }
    await render('/desafios?id=' + group.id)
    expect(host.textContent).toContain('Seu check-in de hoje aguarda revisão.')
    expect(host.querySelector('[name="photo"]')).toBeNull()
  })

  it('celebra a meta coletiva na atividade e volta ao progresso após uma correção', async () => {
    details = { ...details, challenge: { ...group, collectiveGoalDays: 4 }, collectiveProgress: { completedDays: 4, reached: true } }
    await render('/desafios?id=' + group.id)
    const card = () => host.querySelector('.challenge-collective-goal')
    expect(card().textContent).toContain('Meta coletiva alcançada')
    expect(card().querySelector('progress').value).toBe(4)
    expect(card().querySelector('img')).toBeNull()

    details = { ...details, collectiveProgress: { completedDays: 3, reached: false } }
    await click('Atualizar')
    expect(card().textContent).toContain('Meta coletiva em andamento')
    expect(card().querySelector('progress').value).toBe(3)
  })

  it('atualiza o progresso antes de abrir a atividade pelo aviso de meta coletiva', async () => {
    details = { ...details, activityAlerts: true, challenge: { ...group, collectiveGoalDays: 4 },
      collectiveProgress: { completedDays: 3, reached: false } }
    const request = mocks.api.getMockImplementation()
    mocks.api.mockImplementation((url, opts) => url === '/api/challenges/alerts?id=' + group.id + '&offset=0'
      ? Promise.resolve({ delivery: 'off', items: [{ id: 'milestone', kind: 'collective-milestone', text: 'O grupo atingiu a meta.', read: true }], achievements: [] })
      : request(url, opts))
    await render('/desafios?id=' + group.id + '&aba=avisos')
    details = { ...details, collectiveProgress: { completedDays: 4, reached: true } }
    await click('O grupo atingiu a meta.')
    expect(host.querySelector('.challenge-collective-goal h2').textContent).toBe('Meta coletiva alcançada')
    expect(mocks.api.mock.calls.filter(([url]) => url === detailPath)).toHaveLength(2)
  })

  it('abre a conquista do aviso por consulta individual e volta ao mural', async () => {
    details = { ...details, activityAlerts: true }
    const publicationId = 'b76e2a94-c64c-4aee-8a65-48b3875045c1'
    const request = mocks.api.getMockImplementation()
    mocks.api.mockImplementation(async (url, opts) => {
      if (url === `/api/challenges/alerts?id=${group.id}&offset=0`) return {
        delivery: 'off', achievements: [], items: [{ id: 'achievement', kind: 'achievement', text: 'Compartilhou uma conquista.',
          achievementPublicationId: publicationId, actor: 'Lia', read: false }],
      }
      if (url === `/api/challenges/achievements?id=${group.id}&publicationId=${publicationId}`) return {
        item: { id: publicationId, key: 'days7', label: '7 dias de treino', author: { name: 'Lia' }, mine: false },
      }
      if (url === `/api/challenges/achievements?id=${group.id}&offset=0`) return { items: [], ownAchievements: [], nextOffset: null }
      return request(url, opts)
    })
    await render('/desafios?id=' + group.id + '&aba=avisos')
    await act(async () => host.querySelector('.challenge-alert').click())
    expect(sent('/api/challenges/alerts/read')).toEqual([{ id: group.id, alertId: 'achievement' }])
    expect(mocks.api).toHaveBeenCalledWith(`/api/challenges/achievements?id=${group.id}&publicationId=${publicationId}`, { cache: 'no-store' })
    expect(button('Atividade').getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.challenge-wall').textContent).toContain('7 dias de treino')
    await click('Voltar ao mural')
    expect(host.querySelector('.challenge-wall h2').textContent).toBe('Mural de conquistas')
  })

  it('abre a atividade ao seguir um link de dupla em uma API anterior', async () => {
    await render('/desafios?id=' + group.id + '&aba=dupla')
    expect(button('Atividade').getAttribute('aria-pressed')).toBe('true')
    expect(button('Dupla')).toBeUndefined()
    expect(mocks.api.mock.calls.some(([url]) => url === '/api/challenges/pair?id=' + group.id)).toBe(false)
  })

  it('abre a aba de dupla por um aviso autorizado', async () => {
    details = { ...details, activityAlerts: true, pairsEnabled: true }
    const request = mocks.api.getMockImplementation()
    mocks.api.mockImplementation((url, opts) => {
      if (url === '/api/challenges/alerts?id=' + group.id + '&offset=0') {
        return Promise.resolve({ delivery: 'off', items: [{ id: 'pair-invite', kind: 'pair-invite', text: 'Convite de dupla recebido.', read: true }], achievements: [] })
      }
      if (url === '/api/challenges/pair?id=' + group.id) return Promise.resolve({ pair: null, available: [], weekStart: '2026-11-30' })
      return request(url, opts)
    })
    await render('/desafios?id=' + group.id + '&aba=avisos')
    await click('Convite de dupla recebido.')
    expect(button('Dupla').getAttribute('aria-pressed')).toBe('true')
    expect(mocks.api).toHaveBeenCalledWith('/api/challenges/pair?id=' + group.id, { cache: 'no-store' })
    expect(sent('/api/challenges/alerts/read')).toEqual([{ id: group.id, alertId: 'pair-invite' }])
  })

  it('carrega uma foto sob demanda e revoga sua URL após a moderação', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:privada')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    mocks.user = group.organizer
    details = { ...details, challenge: { ...group, isOrganizer: true }, checkins: [entry], ranking: [
      { user: member, points: 1, rank: 1 }, { user: group.organizer, points: 1, rank: 1 },
    ] }
    mocks.apiBlob.mockResolvedValue(new Blob(['foto']))
    await render('/desafios?id=' + group.id)
    await click('Ranking')
    expect([...host.querySelectorAll('.challenge-rank-position')].map(node => node.textContent)).toEqual(['1º', '1º'])
    await click('Atividade')
    expect(mocks.apiBlob).not.toHaveBeenCalled()
    await click('Ver foto')
    expect(mocks.apiBlob).toHaveBeenCalledWith(`/api/challenges/photo?id=${group.id}&checkinId=${entry.id}`, { expectSize: limits.photoBytes })
    expect(create).toHaveBeenCalledOnce()
    expect(host.querySelector('img').getAttribute('src')).toBe('blob:privada')
    await click('Rejeitar')
    const reject = host.querySelector('[name="reason"]')
    reject.value = 'A foto está escura.'
    details = { ...details, checkins: [{ ...entry, status: 'rejected', reason: reject.value }] }
    await submit(reject.form)
    expect(sent('/api/challenges/review')).toEqual([{ id: group.id, checkinId: entry.id, status: 'rejected', reason: reject.value }])
    expect(host.textContent).toContain('Check-in rejeitado.')
    expect(revoke).toHaveBeenCalledWith('blob:privada')
    expect(host.querySelector('img')).toBeNull()
  })

  it('solicita confirmação antes de sair de um desafio', async () => {
    await render('/desafios?id=' + group.id)
    await click('Detalhes')
    await click('Sair do desafio')
    expect(sent('/api/challenges/leave')).toEqual([])
    const dialog = mocks.confirm.mock.calls[0][0]
    await act(async () => dialog.onConfirm())
    expect(sent('/api/challenges/leave')).toEqual([{ id: group.id }])
    expect(host.textContent).toContain('Você saiu do desafio.')
  })

  it.each([
    ['https://treino.example/app', '/#/desafios?convite='],
    ['https://budboost.com.br', '/abrir/desafios#/desafios?convite='],
  ])('monta o convite com a URL do servidor emparelhado em %s', async (base, invitePath) => {
    const code = '1000123456789012345678'
    const invite = { code, expiresAt: Date.parse('2026-12-06T01:00:00Z') }
    mocks.remote = { base: base + '/', headers: { Authorization: 'Bearer exemplo' } }
    mocks.user = group.organizer
    details = { ...details, challenge: { ...group, isOrganizer: true } }
    const request = mocks.api.getMockImplementation()
    mocks.api.mockImplementation((url, opts) => url === '/api/challenges/invite' ? Promise.resolve({ invite }) : request(url, opts))
    await render('/desafios?id=' + group.id)
    await click('Detalhes')
    await click('Gerar novo convite')
    await act(async () => mocks.confirm.mock.calls[0][0].onConfirm())
    expect(sent('/api/challenges/invite')).toEqual([{ id: group.id }])
    expect(host.textContent).toContain(`${base}${invitePath}${code}`)
    expect(host.textContent).not.toContain('Bearer')
  })
})

describe('interações dentro do desafio', () => {
  const base = '/api/challenges'
  const peer = { id: 'peer', name: 'Paulo' }
  const social = { reactionCounts: { like: 0, cheer: 0, together: 0 }, myReaction: null, commentCount: 0 }
  const shared = { ...entry, user: peer, status: 'approved', shareWithGroup: true, social }
  const current = (overrides = {}) => {
    details = { ...details, relationships: { following: [], blocked: [] },
      ranking: [{ user: member, rank: 1, points: 2 }, { user: peer, rank: 2, points: 1 }], checkins: [shared], ...overrides }
  }
  const mockSocial = handler => {
    const fallback = mocks.api.getMockImplementation()
    mocks.api.mockImplementation((url, opts) => handler(url, opts) ?? fallback(url, opts))
  }
  const openGroup = () => render('/desafios?id=' + group.id)

  it('oferece Boa estreia no mesmo incentivo e exibe o selo somente em publicações compartilhadas', async () => {
    const debut = { ...shared, id: 'debut-photo', debut: true }
    current({ checkins: [debut, { ...shared, id: 'other-public' },
      { ...shared, id: 'private', debut: true, user: member, shareWithGroup: false }] })
    mockSocial((url, opts) => {
      if (url !== base + '/reaction') return
      const selected = JSON.parse(opts.body).reaction
      return Promise.resolve({ social: { ...social, myReaction: selected,
        reactionCounts: { ...social.reactionCounts, cheer: selected ? 1 : 0 } } })
    })
    await openGroup()
    expect(host.querySelectorAll('.challenge-debut')).toHaveLength(1)
    expect(button('Boa! 0')).toBeDefined()
    await click('Boa estreia! 0')
    expect(button('Boa estreia! 1').getAttribute('aria-pressed')).toBe('true')
    await click('Boa estreia! 1')
    expect(sent(base + '/reaction')).toEqual([
      { id: group.id, checkinId: debut.id, reaction: 'cheer' },
      { id: group.id, checkinId: debut.id, reaction: null },
    ])
  })

  it('alterna a reação do participante e esconde interações se o check-in não for público', async () => {
    current({ checkins: [shared, { ...shared, id: 'private', shareWithGroup: false }] })
    mockSocial((url, opts) => {
      if (url !== base + '/reaction') return
      const selected = JSON.parse(opts.body).reaction
      return Promise.resolve({ social: { ...social, myReaction: selected,
        reactionCounts: { ...social.reactionCounts, cheer: selected ? 1 : 0 } } })
    })
    await openGroup()
    expect(host.querySelectorAll('[aria-label="Interações deste check-in"]')).toHaveLength(1)
    await click('Boa! 0')
    expect(button('Boa! 1').getAttribute('aria-pressed')).toBe('true')
    await click('Boa! 1')
    expect(button('Boa! 0').getAttribute('aria-pressed')).toBe('false')
    expect(sent(base + '/reaction')).toEqual([
      { id: group.id, checkinId: shared.id, reaction: 'cheer' },
      { id: group.id, checkinId: shared.id, reaction: null },
    ])
  })

  it('mostra a mesma reação no resumo e no feed sem remontar o painel', async () => {
    current({ checkins: [shared] })
    mockSocial((url, opts) => {
      if (url.startsWith(base + '/weekly?')) return Promise.resolve({
        weekStart: '2026-11-30', weekEnd: '2026-12-06', totalCheckins: 1,
        checkins: [{ checkinId: shared.id, user: peer, day: shared.day, myReaction: null }],
      })
      if (url === base + '/reaction') {
        const selected = JSON.parse(opts.body).reaction
        return Promise.resolve({ social: { ...social, myReaction: selected,
          reactionCounts: { ...social.reactionCounts, cheer: selected ? 1 : 0 } } })
      }
    })
    await openGroup()
    const feed = host.querySelector('.challenge-feed-entry')
    await click('Boa!')
    expect(button('Boa! 1').getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.challenge-weekly').textContent).toContain('Incentivo registrado.')
    await click('Boa! 1')
    expect(host.querySelector('.challenge-feed-entry')).toBe(feed)
    expect(button('Boa! 0').getAttribute('aria-pressed')).toBe('false')
    expect(button('Boa!')).toBeDefined()
    expect(sent(base + '/reaction')).toEqual([
      { id: group.id, checkinId: shared.id, reaction: 'cheer', onlyIfAbsent: true },
      { id: group.id, checkinId: shared.id, reaction: null },
    ])
  })

  it('carrega e pagina a conversa sob demanda, publica um comentário e confirma a remoção do próprio', async () => {
    const comments = [{ id: 'comment_peer', user: peer, text: 'Vamos juntos!', createdAt: 1 }]
    current({ checkins: [{ ...shared, social: { ...social, commentCount: comments.length } }] })
    mockSocial((url, opts) => {
      if (url.startsWith(base + '/comments?')) {
        const offset = new URL(url, 'https://budboost.test').searchParams.get('offset')
        return Promise.resolve(offset ? { comments: [{ id: 'past', user: peer, text: 'Ótimo treino!' }], nextOffset: null }
          : { comments: [...comments], nextOffset: 1 })
      }
      if (url === base + '/comment' && opts.method === 'POST') {
        const comment = { id: 'comment_self', user: member, text: JSON.parse(opts.body).text, createdAt: 2 }
        comments.push(comment)
        return Promise.resolve({ comment })
      }
      if (url.startsWith(base + '/comment?') && opts.method === 'DELETE') {
        comments.splice(1, 1)
        return Promise.resolve({ ok: true })
      }
    })
    await openGroup()
    expect(mocks.api.mock.calls.some(([url]) => url.startsWith(base + '/comments?'))).toBe(false)
    await click('1 comentário')
    expect(host.textContent).toContain('Vamos juntos!')
    expect(button('Apagar comentário')).toBeUndefined()
    await click('Ver mais comentários')
    expect(host.textContent).toContain('Ótimo treino!')
    const field = host.querySelector('textarea[name="text"]')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '  Boa sessão!  ')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await submit(field.form)
    expect(sent(base + '/comment')).toEqual([{ id: group.id, checkinId: shared.id, text: 'Boa sessão!', requestId: expect.any(String) }])
    expect(host.textContent).toContain('Boa sessão!')
    expect(button('2 comentários')).toBeDefined()
    await click('Apagar comentário')
    expect(mocks.api.mock.calls.some(([, opts]) => opts?.method === 'DELETE')).toBe(false)
    await act(async () => mocks.confirm.mock.calls.at(-1)[0].onConfirm())
    expect(mocks.api.mock.calls).toContainEqual([base + '/comment?id=' + group.id + '&checkinId=' + shared.id + '&commentId=comment_self', { method: 'DELETE' }])
    expect(host.textContent).not.toContain('Boa sessão!')
  })

  it('manda uma denúncia sem abrir ferramentas de revisão para participantes comuns', async () => {
    current()
    await openGroup()
    expect(button('Denúncias')).toBeUndefined()
    await click('Denunciar check-in')
    const field = fieldByLabel('Motivo da denúncia')
    field.value = 'privacy'
    await submit(field.form)
    expect(sent(base + '/report')).toEqual([{ id: group.id, checkinId: shared.id, reason: 'privacy' }])
    expect(host.textContent).toContain('Denúncia enviada.')
  })

  it('abre denúncias da organização e só oculta conteúdo após confirmação', async () => {
    mocks.user = group.organizer
    current({ challenge: { ...group, isOrganizer: true } })
    mockSocial((url, opts) => {
      if (url === base + '/reports?id=' + group.id) return Promise.resolve({ reports: [
        { id: 'report1', checkinId: shared.id, reason: 'abuse', author: peer, day: group.today },
      ], nextOffset: null })
      if (url === base + '/moderate') {
        expect(JSON.parse(opts.body)).toEqual({ id: group.id, reportId: 'report1', action: 'hide' })
        details = { ...details, checkins: [] }
        return Promise.resolve({ ok: true })
      }
    })
    await openGroup()
    await click('Denúncias')
    expect(host.textContent).toContain('Ofensa ou assédio')
    await click('Ocultar conteúdo')
    expect(sent(base + '/moderate')).toEqual([])
    await act(async () => mocks.confirm.mock.calls.at(-1)[0].onConfirm())
    expect(host.textContent).toContain('Conteúdo ocultado no grupo.')
    expect(button('Ver foto')).toBeUndefined()
  })

  it('limita o filtro pelo servidor e fecha a foto ao bloquear; desbloqueio não volta a seguir', async () => {
    current()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:privada')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    mocks.apiBlob.mockResolvedValue(new Blob(['synthetic'], { type: 'image/png' }))
    mockSocial((url, opts) => {
      const query = new URL(url, 'https://budboost.test').searchParams
      if (url.startsWith(detailPath) && query.get('feed') === 'following') {
        return Promise.resolve({ ...details, checkins: details.relationships.following.includes(peer.id) ? [shared] : [],
          nextOffset: query.has('offset') ? null : details.nextOffset ?? 2 })
      }
      if (url === base + '/relationship') {
        const { operation } = JSON.parse(opts.body)
        const relationships = { following: operation === 'follow' ? [peer.id] : [], blocked: operation === 'block' ? [peer.id] : [],
          ...(operation === 'block' ? { blockedMembers: [peer] } : {}) }
        const ranking = [{ user: member, rank: 1, points: 2 },
          ...(operation === 'block' ? [] : [{ user: peer, rank: 2, points: 1 }])]
        details = { ...details, ranking, relationships, checkins: operation === 'unblock' ? [shared] : [] }
        return Promise.resolve({ relationships })
      }
    })
    await openGroup()
    await click('Pessoas')
    await click('Seguir')
    expect(sent(base + '/relationship')).toEqual([{ id: group.id, userId: peer.id, operation: 'follow' }])
    await click('Seguindo')
    expect(mocks.api.mock.calls.some(([url]) => url === detailPath + '&feed=following')).toBe(true)
    await click('Ver mais check-ins')
    expect(mocks.api.mock.calls.some(([url]) => url === detailPath + '&offset=2&feed=following')).toBe(true)
    await click('Ver foto')
    expect(host.querySelector('img[alt="Foto do check-in de Paulo"]').src).toBe('blob:privada')
    await click('Bloquear')
    expect(sent(base + '/relationship')).toHaveLength(1)
    await act(async () => mocks.confirm.mock.calls.at(-1)[0].onConfirm())
    expect(revoke).toHaveBeenCalledWith('blob:privada')
    expect(button('Ver foto')).toBeUndefined()
    expect(button('Desbloquear').getAttribute('aria-label')).toBe('Desbloquear Paulo')
    await click('Desbloquear')
    expect(button('Seguir')).toBeDefined()
    expect(button('Ver foto')).toBeUndefined()
    await click('Todos')
    expect(button('Ver foto')).toBeDefined()
  })

  it('retira uma publicação pelo autor e revoga a foto aberta e a conversa imediatamente', async () => {
    current({ checkins: [{ ...shared, user: member }] })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:owner')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    mocks.apiBlob.mockResolvedValue(new Blob(['synthetic'], { type: 'image/png' }))
    mockSocial((url, opts) => {
      if (url === base + '/audience') {
        expect(opts.method).toBe('PATCH')
        expect(JSON.parse(opts.body)).toEqual({ id: group.id, checkinId: shared.id, shareWithGroup: false })
        const checkin = { ...shared, user: member, shareWithGroup: false, social: undefined }
        details = { ...details, checkins: [checkin] }
        return Promise.resolve({ checkin })
      }
    })
    await openGroup()
    await click('Ver foto')
    await click('Tornar foto privada')
    expect(revoke).toHaveBeenCalledWith('blob:owner')
    expect(host.querySelector('[aria-label="Interações deste check-in"]')).toBeNull()
    expect(button('Compartilhar foto com o grupo')).toBeDefined()
    expect(mocks.apiBlob).toHaveBeenCalledTimes(1)
  })

  it('abre o check-in do aviso com autorização individual mesmo fora da página, sem carregar a foto automaticamente', async () => {
    current({ checkins: [] })
    mockSocial(url => url === base + '/checkin?id=' + group.id + '&checkinId=' + shared.id
      ? Promise.resolve({ checkin: shared }) : undefined)
    await render('/desafios?id=' + group.id + '&aba=atividade&checkin=' + shared.id)
    expect(host.textContent).toContain('Atividade do aviso')
    expect(button('Ver foto')).toBeDefined()
    expect(mocks.apiBlob).not.toHaveBeenCalled()
  })

  it('abre Avisos por link direto e não mostra um check-in retirado que aparece em uma página antiga', async () => {
    current({ activityAlerts: true })
    mockSocial(url => {
      if (url === base + '/alerts?id=' + group.id + '&offset=0') return Promise.resolve({
        items: [{ id: 'alert1', checkinId: shared.id, kind: 'checkin-approved', actor: peer.name, text: 'Check-in aprovado',
          createdAt: Date.now(), read: false }], unreadCount: 1, nextOffset: null, browserReady: false, delivery: 'off', achievements: [],
      })
      if (url === base + '/checkin?id=' + group.id + '&checkinId=' + shared.id) {
        return Promise.reject(Object.assign(new Error('Não encontrado'), { status: 404 }))
      }
    })
    await render('/desafios?id=' + group.id + '&aba=avisos')
    expect(button('Avisos').getAttribute('aria-pressed')).toBe('true')
    await act(async () => host.querySelector('.challenge-alert').click())
    expect(sent(base + '/alerts/read')).toEqual([{ id: group.id, alertId: 'alert1' }])
    expect(button('Atividade').getAttribute('aria-pressed')).toBe('true')
    expect(host.textContent).toContain('Esta atividade não está mais disponível no desafio.')
    expect(button('Ver foto')).toBeUndefined()
    expect(mocks.apiBlob).not.toHaveBeenCalled()
  })
})
