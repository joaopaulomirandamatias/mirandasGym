// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ api: vi.fn(), apiBlob: vi.fn(), prepare: vi.fn(), confirm: vi.fn(), user: null, workouts: [], remote: null }))
vi.mock('../lib/api.js', () => ({ api: mocks.api, apiBlob: mocks.apiBlob, appBase: () => '/', remoteAuth: () => mocks.remote }))
vi.mock('../lib/challenge-photo.js', () => ({ prepareChallengePhoto: mocks.prepare }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: mocks.confirm }))
vi.mock('../store/useStore.js', () => {
  const getState = () => ({ user: mocks.user, S: { workouts: mocks.workouts } })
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
  details = { challenge: group, checkins: [], ranking: [], nextOffset: null }
  mocks.api.mockImplementation(async (url, opts) => {
    if (url === '/api/challenges' && !opts) return { challenges: [group], limits }
    if (url === '/api/challenges' || url === '/api/challenges/preview' || url === '/api/challenges/join') return { challenge: details.challenge }
    if (url === detailPath) return details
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

  it('envia a foto sem compartilhamento por padrão e vincula um treino no fuso do desafio', async () => {
    const workout = { id: 'treino-1', name: 'Treino A', end: Date.parse('2026-12-05T01:00:00Z'), d: '2026-12-05' }
    mocks.workouts = [workout, { id: 'treino-2', name: 'Treino B', d: '2026-12-03' }]
    mocks.prepare.mockResolvedValue('fotoPNG')
    await render(`/desafios?id=${group.id}&treino=${workout.id}`)
    const form = host.querySelector('form')
    expect(form.querySelector('[name="share"]').checked).toBe(false)
    expect(form.querySelector('select').value).toBe(workout.id)
    expect(form.querySelector('select').textContent).not.toContain('Treino B')
    const file = new File(['imagem'], 'treino.jpg', { type: 'image/jpeg' })
    const files = new DataTransfer()
    files.items.add(file)
    form.querySelector('[name="photo"]').files = files.files
    await submit(form)
    expect(mocks.prepare).toHaveBeenCalledWith(file, limits)
    expect(sent(checkinPath)).toEqual([{ id: group.id, photo: 'fotoPNG', shareWithGroup: false, workoutId: workout.id }])
    expect(host.textContent).toContain('Check-in enviado para validação.')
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

  it('preserva o estado do próprio check-in quando ele está fora da primeira página', async () => {
    details = { ...details, ownTodayStatus: 'pending', nextOffset: 30 }
    await render('/desafios?id=' + group.id)
    expect(host.textContent).toContain('Seu check-in de hoje aguarda revisão.')
    expect(host.querySelector('[name="photo"]')).toBeNull()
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

  it('monta o convite com a URL do servidor emparelhado', async () => {
    const base = 'https://treino.example/app'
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
    expect(host.textContent).toContain(`${base}/#/desafios?convite=${code}`)
    expect(host.textContent).not.toContain('Bearer')
  })
})
