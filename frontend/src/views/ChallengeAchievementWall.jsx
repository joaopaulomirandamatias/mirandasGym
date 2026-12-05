import { useEffect, useId, useRef, useState } from 'react'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'
import { api } from '../lib/api.js'
import { publishWithRules } from '../components/CommunityRules.jsx'
import { confirmSheet } from '../sheets.jsx'
import './challenge-achievement-wall.css'

const endpoint = '/api/challenges/achievements'
const inaccessible = new Set([401, 403, 404])
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
const validLabel = value => typeof value === 'string' && !!value.trim()
const route = fields => `${endpoint}?${new URLSearchParams(fields)}`
const background = { page: null, item: null, phase: 'loading', error: '', unavailable: false }
const visibility = 'Os participantes ativos do desafio podem ver seu nome e o nome da conquista. Pessoas bloqueadas ficam sem acesso.'

function publication(row) {
  if (!validId(row?.id) || !validId(row?.key) || !validLabel(row?.label)) return null
  return { id: row.id, key: row.key, label: row.label, mine: row.mine === true,
    name: validLabel(row.author?.name) ? row.author.name : 'Participante' }
}

function wallPage(value, offset) {
  if (!Array.isArray(value?.items) || !Array.isArray(value?.ownAchievements)) throw new Error('invalid achievement wall')
  const items = value.items.map(publication).filter(Boolean)
  const own = value.ownAchievements.flatMap(row => {
    if (!validId(row?.key) || !validLabel(row?.label)) return []
    const publicationId = validId(row.publicationId) ? row.publicationId : null
    return row.earned === true || publicationId ? [{ key: row.key, label: row.label, publicationId }] : []
  })
  const next = value.nextOffset
  return { items, own, next: Number.isSafeInteger(next) && next > offset ? next : null }
}

function mergePages(previous, next) {
  const items = new Map(previous.items.map(item => [item.id, item]))
  for (const item of next.items) items.set(item.id, item)
  return { ...next, items: [...items.values()] }
}

function PublicationLabel({ item }) {
  return <div className="challenge-wall-label">
    <Icon name="medal" aria-hidden="true" />
    <span><strong>{item.label}</strong><span className="small muted">{item.mine ? 'Você' : item.name}</span></span>
  </div>
}

function WallPanel({ challengeId, publicationId, choose, focus, notice, announce }) {
  const lookingAtItem = publicationId != null
  const heading = useRef(null)
  const headingId = useId()
  const ownHeadingId = useId()
  const scope = useRef(null)
  const [screen, setScreen] = useState(background)

  async function run(phase, task, failure) {
    const request = scope.current
    if (!request || request.locked) return
    request.locked = true
    const current = () => scope.current === request
    const show = update => { if (current()) setScreen(update) }
    show(previous => ({ ...previous, phase, error: '' }))
    try {
      await task(show, current)
    } catch (error) {
      show(previous => ({ ...previous, error: failure(error) }))
    } finally {
      request.locked = false
      show(previous => ({ ...previous, phase: null }))
    }
  }

  async function fetchPage(offset, show) {
    try {
      const page = wallPage(await api(route({ id: challengeId, offset }), { cache: 'no-store' }), offset)
      show(previous => ({ ...previous, unavailable: false,
        page: offset > 0 && previous.page ? mergePages(previous.page, page) : page }))
      return true
    } catch (error) {
      if (inaccessible.has(error?.status)) {
        show(previous => ({ ...previous, page: null, unavailable: true }))
        return false
      }
      throw error
    }
  }

  const load = (offset = 0) => run(offset > 0 ? 'more' : 'loading', async (show, current) => {
    if (!lookingAtItem) {
      const received = await fetchPage(offset, show)
      if (received && offset > 0 && current()) announce('Lista de conquistas atualizada.')
      return
    }
    if (!validId(publicationId)) { show(previous => ({ ...previous, unavailable: true })); return }
    try {
      const response = await api(route({ id: challengeId, publicationId }), { cache: 'no-store' })
      const item = publication(response?.item)
      show(previous => ({ ...previous, item: item?.id === publicationId ? item : null, unavailable: item?.id !== publicationId }))
    } catch (error) {
      if (error?.status !== 400 && !inaccessible.has(error?.status)) throw error
      show(previous => ({ ...previous, item: null, unavailable: true }))
    }
  }, () => lookingAtItem ? 'Não foi possível abrir a conquista. Tente novamente.' : 'Não foi possível carregar o mural. Tente novamente.')

  useEffect(() => {
    scope.current = { locked: false }
    if (focus) heading.current?.focus()
    void load()
    return () => { scope.current = null }
  }, [])

  function save(row, withdraw) {
    const request = scope.current
    if (!request || request.locked) return
    const action = withdraw ? 'Retirar do mural' : 'Publicar no mural'
    confirmSheet({
      title: `${action}?`,
      message: withdraw
        ? 'A conquista sai do mural, e o aviso antigo deixa de abrir a publicação.'
        : `${visibility} Os avisos seguem as preferências de quem recebe. Publicar no mural não repete um aviso já enviado.`,
      confirmText: action,
      cancelText: 'Cancelar',
      danger: withdraw,
      onConfirm: () => {
        if (scope.current !== request) return
        return run('saving', async (show, current) => {
          try {
            if (withdraw) {
              const response = await api(route({ id: challengeId, publicationId: row.publicationId }), { method: 'DELETE' })
              if (response?.ok !== true) throw new Error('invalid achievement withdrawal')
            } else {
              const response = await publishWithRules(() => api(endpoint, {
                method: 'POST', body: JSON.stringify({ id: challengeId, achievement: row.key }),
              }))
              const added = publication(response?.item)
              if (!added?.mine || added.key !== row.key) throw new Error('invalid achievement publication')
            }
          } catch (error) {
            if (!inaccessible.has(error?.status)) throw error
            if (!current()) return
            announce('')
            if (lookingAtItem) show(previous => ({ ...previous, item: null, unavailable: true }))
            else {
              show(previous => ({ ...previous, page: null }))
              await fetchPage(0, show)
            }
            return
          }
          if (!current()) return
          announce(withdraw ? 'Conquista retirada do mural.' : 'Conquista publicada no mural.')
          if (lookingAtItem) { choose(null); return }
          show(previous => ({ ...previous, page: null }))
          try { await fetchPage(0, show) }
          catch { show(previous => ({ ...previous, error: 'Não foi possível atualizar o mural. Tente novamente.' })) }
        }, error => error?.status === 409
          ? 'A conquista ainda não está disponível para publicação.'
          : 'Não foi possível concluir a alteração no mural. Tente novamente.')
      }
    })
  }

  const { page, item, phase, error, unavailable } = screen
  const busy = phase !== null
  if (!lookingAtItem && unavailable) return null

  return <section className="card challenge-card challenge-wall" aria-labelledby={headingId}>
    <h2 ref={heading} id={headingId} tabIndex={-1}>{lookingAtItem ? 'Conquista compartilhada' : 'Mural de conquistas'}</h2>
    {phase && <p className="small muted" role="status">{phase === 'saving' ? 'Salvando…' : lookingAtItem ? 'Carregando conquista…' : 'Carregando conquistas…'}</p>}
    {notice && <p className="small" role="status">{notice}</p>}
    {error && <p className="intg-problem" role="alert">{error}</p>}
    {unavailable && <p role="status">Esta conquista não está mais disponível no desafio.</p>}
    {error && !busy && <Button type="button" variant="ghost" onClick={() => load()}>Atualizar mural</Button>}
    {lookingAtItem && <>
      {item && <div className="challenge-wall-row">
        <PublicationLabel item={item} />
        {item.mine && <Button type="button" variant="ghost" disabled={busy}
          onClick={() => save({ publicationId: item.id }, true)}>Retirar do mural</Button>}
      </div>}
      <div><Button type="button" variant="ghost" icon="chevronLeft" disabled={busy}
        onClick={() => choose(null)}>Voltar ao mural</Button></div>
    </>}
    {page && <>
      {!page.items.length && <p className="muted">Nenhuma conquista publicada para mostrar.</p>}
      {page.items.length > 0 && <ul className="challenge-wall-list" aria-label="Conquistas publicadas">
        {page.items.map(row => <li className="challenge-wall-row" key={row.id}>
          <PublicationLabel item={row} />
          <Button type="button" variant="ghost" trailingIcon="chevronRight" disabled={busy}
            aria-label={`Abrir ${row.label} de ${row.mine ? 'você' : row.name}`} onClick={() => choose(row.id)}>Abrir conquista</Button>
        </li>)}
      </ul>}
      {page.next !== null && <div><Button type="button" variant="ghost" disabled={busy}
        onClick={() => load(page.next)}>Ver mais conquistas</Button></div>}
      {page.own.length > 0 && <section className="challenge-wall-own" aria-labelledby={ownHeadingId}>
        <h3 id={ownHeadingId}>Suas conquistas</h3>
        <p className="small muted">{visibility} Seu histórico de treinos fica em Meu progresso.</p>
        <ul className="challenge-wall-list">
          {page.own.map(row => <li className="challenge-wall-row" key={row.key}>
            <div className="challenge-wall-label"><Icon name="medal" aria-hidden="true" /><strong>{row.label}</strong></div>
            {row.publicationId
              ? <Button type="button" variant="ghost" disabled={busy} aria-label={`Retirar ${row.label} do mural`}
                onClick={() => save(row, true)}>Retirar do mural</Button>
              : <Button type="button" variant="tinted" disabled={busy} aria-label={`Publicar ${row.label} no mural`}
                onClick={() => save(row, false)}>Publicar no mural</Button>}
          </li>)}
        </ul>
      </section>}
    </>}
  </section>
}

function ChallengeWall({ challengeId, publicationId, openAchievement }) {
  const [selection, setSelection] = useState()
  const [notice, announce] = useState('')
  const changeFocus = useRef(false)
  const selected = openAchievement || selection === undefined ? publicationId : selection
  function choose(id) {
    changeFocus.current = true
    if (id != null) announce('')
    if (openAchievement) openAchievement(id)
    else setSelection(id)
  }
  return <WallPanel key={selected == null ? 'wall' : `publication:${selected}`} challengeId={challengeId} publicationId={selected}
    choose={choose} focus={selected != null || changeFocus.current} notice={notice} announce={announce} />
}

export default function ChallengeAchievementWall(props) {
  return props.challengeId ? <ChallengeWall key={props.challengeId} {...props} /> : null
}
