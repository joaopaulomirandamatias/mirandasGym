import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Button, Row, Section, TextArea, TextField } from '../components/ui.jsx'
import Icon from '../components/Icon.jsx'
import { api, apiBlob, appBase, remoteAuth } from '../lib/api.js'
import { prepareChallengePhoto } from '../lib/challenge-photo.js'
import { copyText } from '../lib/clipboard.js'
import { todayISO } from '../lib/format.js'
import { confirmSheet } from '../sheets.jsx'
import { useStore } from '../store/useStore.js'

const BASE = '/api/challenges'
const PAGE = '/desafios'
const PHASE = { upcoming: 'Agendado', open: 'Em andamento', ended: 'Encerrado' }
const STATUS = { pending: 'Aguardando validação', approved: 'Aprovado', rejected: 'Rejeitado' }
const pending = { loading: true }
const DAY_MS = 86400000
const goalNumber = new Intl.NumberFormat('pt-BR')
const dateLabel = date => date.split('-').reverse().join('/')
const daysInPeriod = ({ startDate, endDate }) => (Date.parse(endDate) - Date.parse(startDate)) / DAY_MS + 1
const validDaysLabel = days => days === 1 ? '1 dia válido' : `${goalNumber.format(days)} dias válidos`
const person = user => user?.name || 'Participante'
const members = n => n === 1 ? '1 participante' : `${n} participantes`
const points = n => n === 1 ? '1 ponto' : `${n} pontos`
const path = (route, params) => BASE + route + (params ? '?' + new URLSearchParams(params) : '')
const post = (route, body) => api(path(route), { method: 'POST', body: JSON.stringify(body) })
const message = (error, fallback) => error?.status > 0 && error.message ? error.message : fallback

function useRequest(route, revision = 0, code) {
  const [result, setResult] = useState(null)
  useEffect(() => {
    if (!route) return
    let active = true
    const request = code === undefined ? api(route) : post('/preview', { code })
    const save = values => { if (active) setResult({ route, revision, code, ...values }) }
    request.then(data => save({ data }), error => save({ error }))
    return () => { active = false }
  }, [route, revision, code])
  if (!route) return {}
  return result?.route === route && result.revision === revision && result.code === code ? result : pending
}

function useAction() {
  const active = useRef(false)
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const run = async (request, done) => {
    if (!active.current || running.current) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      const result = await request()
      if (active.current) done(result)
    } catch (error) {
      if (active.current) setError(error?.message || 'Não foi possível concluir esta ação. Tente novamente.')
    } finally {
      running.current = false
      if (active.current) setBusy(false)
    }
  }
  return { run, busy, error }
}

function Problem({ children }) {
  return children ? <p className="intg-problem" role="alert">{children}</p> : null
}

function Field({ label, children }) {
  return <label className="intg-field"><span className="intg-label">{label}</span>{children}</label>
}

function ChallengeRules({ challenge }) {
  return <>
    <p className="intg-lead">{dateLabel(challenge.startDate)} a {dateLabel(challenge.endDate)} · {challenge.timeZone}</p>
    <p>Organização · {person(challenge.organizer)}</p>
    <h3 className="sec">Regulamento</h3>
    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{challenge.rules}</p>
  </>
}

function InvitePreview({ code, open }) {
  const [attempt, setAttempt] = useState(0)
  const { data, loading, error } = useRequest(path('/preview'), attempt, code)
  const join = useAction()
  return <section className="card" aria-labelledby="challenge-preview-title">
    <h2 id="challenge-preview-title">Convite para um desafio privado</h2>
    {loading && <p role="status">Carregando o convite…</p>}
    <Problem>{error && message(error, 'Não foi possível abrir o convite.')}</Problem>
    {error && error.code !== 'invite-invalid' && <Button type="button" onClick={() => setAttempt(n => n + 1)}>Tentar novamente</Button>}
    {data && <>
      <h3>{data.challenge.title}</h3>
      <ChallengeRules challenge={data.challenge} />
      {data.challenge.collectiveGoalDays !== undefined && <p className="intg-lead">
        Meta coletiva de {validDaysLabel(data.challenge.collectiveGoalDays)}.{' '}
        Cada participante pode somar um dia válido por dia do desafio.
      </p>}
      {data.challenge.individualGoalDays !== undefined && <p className="intg-lead">
        Meta individual de {validDaysLabel(data.challenge.individualGoalDays)} por participante.
      </p>}
      <Problem>{join.error}</Problem>
      <Button type="button" variant="primary" disabled={join.busy} onClick={() => join.run(() => post('/join', { code }), open)}>
        {join.busy ? 'Entrando…' : 'Participar do desafio'}
      </Button>
    </>}
  </section>
}

function CreateChallenge({ create, limits }) {
  const action = useAction()
  const [dates, setDates] = useState(() => {
    const today = todayISO()
    return { startDate: today, endDate: today }
  })
  const [collectiveInput, setCollectiveInput] = useState('')
  const changeDate = event => {
    const { name, value } = event.currentTarget
    setDates(previous => ({ ...previous, [name]: value }))
  }
  const duration = daysInPeriod(dates)
  const maxCollectiveDays = duration >= 1 && duration <= limits.maxDays ? duration * limits.maxMembers : undefined
  const collectiveDays = Number(collectiveInput)
  const maxIndividualDays = Number.isSafeInteger(collectiveDays) && collectiveDays >= 1 && collectiveDays <= maxCollectiveDays
    ? Math.min(duration, collectiveDays) : null
  const submit = event => {
    event.preventDefault()
    const body = Object.fromEntries(new FormData(event.currentTarget))
    body.title = body.title.trim()
    body.rules = body.rules.trim()
    body.timeZone = body.timeZone.trim()
    for (const field of ['collectiveGoalDays', 'individualGoalDays']) {
      if (body[field]) body[field] = Number(body[field])
      else delete body[field]
    }
    action.run(() => post('', body), create)
  }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo'
  return <form className="card" onSubmit={submit}>
    <h2>Novo desafio privado</h2>
    <Field label="Nome do desafio"><TextField name="title" maxLength={80} required /></Field>
    <Field label="Regulamento"><TextArea name="rules" maxLength={2000} rows={4} required /></Field>
    <Field label="Primeiro dia"><TextField name="startDate" type="date" value={dates.startDate} onChange={changeDate} required /></Field>
    <Field label="Último dia"><TextField name="endDate" type="date" value={dates.endDate} onChange={changeDate} required /></Field>
    <Field label="Fuso horário"><TextField name="timeZone" defaultValue={zone} maxLength={80} required autoCapitalize="none" spellCheck={false} /></Field>
    <p className="intg-lead">O desafio pode durar até {limits.maxDays} dias. O fuso define quando começa um novo dia para todos os participantes.</p>
    <Field label="Meta coletiva em dias válidos (opcional)">
      <TextField name="collectiveGoalDays" type="number" min={1} max={maxCollectiveDays} step={1} inputMode="numeric"
        value={collectiveInput} onChange={event => setCollectiveInput(event.currentTarget.value)} aria-describedby="collective-goal-help" />
    </Field>
    <p className="intg-lead" id="collective-goal-help">
      Cada participante soma um dia válido quando seu check-in é aprovado.
      {maxCollectiveDays > 0 && ` Neste período, a meta pode ser de até ${goalNumber.format(maxCollectiveDays)} dias válidos somados pela turma.`}
    </p>
    {maxIndividualDays !== null && <>
      <Field label="Meta individual em dias válidos (opcional)">
        <TextField name="individualGoalDays" type="number" min={1} max={maxIndividualDays} step={1} inputMode="numeric" aria-describedby="individual-goal-help" />
      </Field>
      <p className="intg-lead" id="individual-goal-help">Proponha até {validDaysLabel(maxIndividualDays)} por participante.</p>
    </>}
    <Problem>{action.error}</Problem>
    <Button type="submit" variant="primary" disabled={action.busy}>{action.busy ? 'Criando…' : 'Criar desafio'}</Button>
  </form>
}

function ChallengeIndex({ index, open, preview, retry }) {
  const [creating, setCreating] = useState(false)
  const submit = event => {
    event.preventDefault()
    const code = String(new FormData(event.currentTarget).get('code')).trim()
    if (code) preview(code)
  }
  return <>
    <form className="card" onSubmit={submit}>
      <h2>Entrar com um convite</h2>
      <Field label="Código do convite"><TextField name="code" required maxLength={22} autoCapitalize="none" autoComplete="off" spellCheck={false} /></Field>
      <Button type="submit">Ver regulamento</Button>
    </form>
    {index.loading && <p role="status">Carregando desafios…</p>}
    <Problem>{index.error && message(index.error, 'Não foi possível carregar seus desafios.')}</Problem>
    {index.error && <Button type="button" onClick={retry}>Tentar novamente</Button>}
    {index.data && <>
      <Section title="Meus desafios">
        {index.data.challenges.map(challenge => <Row key={challenge.id} title={challenge.title} icon="trophy"
          subtitle={`${PHASE[challenge.phase]} · ${members(challenge.memberCount)}`} accessory="chevron"
          onClick={() => open({ challenge })} />)}
        {!index.data.challenges.length && <Row title="Você ainda não participa de um desafio." />}
      </Section>
      {creating ? <CreateChallenge create={open} limits={index.data.limits} />
        : <Button type="button" icon="plus" variant="primary" onClick={() => setCreating(true)}>Novo desafio</Button>}
    </>}
  </>
}

function inviteLink(code) {
  const server = remoteAuth()?.base || location.origin + appBase()
  return server.replace(/\/+$/, '') + '/#' + PAGE + '?' + new URLSearchParams({ convite: code })
}

function InviteTools({ challenge, invite, save, notify, busy }) {
  const action = useAction()
  const generate = () => action.run(() => post('/invite', { id: challenge.id }), ({ invite }) => save(invite))
  const replace = () => confirmSheet({
    title: 'Gerar um novo convite?', message: 'O link anterior será invalidado. As pessoas que já entraram continuam no desafio.',
    confirmText: 'Gerar convite', cancelText: 'Cancelar', onConfirm: generate,
  })
  const link = invite && inviteLink(invite.code)
  return <section className="card" aria-labelledby="challenge-invite-title">
    <h2 id="challenge-invite-title">Convite</h2>
    {link && <>
      <p className="intg-url">{link}</p>
      <p className="intg-lead">Válido até {new Date(invite.expiresAt).toLocaleString('pt-BR', { timeZone: challenge.timeZone })} no fuso do desafio.</p>
      <Button type="button" icon="copy" onClick={async () => notify(await copyText(link) ? 'Link copiado.' : 'Selecione e copie o link acima.')}>
        Copiar convite
      </Button>
    </>}
    <Problem>{action.error}</Problem>
    <Button type="button" variant="ghost" disabled={busy || action.busy} onClick={replace}>
      {action.busy ? 'Gerando…' : 'Gerar novo convite'}
    </Button>
  </section>
}

function workoutsToday(workouts, challenge) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: challenge.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  })
  return workouts.filter(workout => {
    if (!workout?.id) return false
    const time = workout.end ?? workout.start
    if (!Number.isFinite(time) || Math.abs(time) >= 8.64e15) return workout.d === challenge.today
    const parts = Object.fromEntries(formatter.formatToParts(time).map(part => [part.type, part.value]))
    return `${parts.year}-${parts.month}-${parts.day}` === challenge.today
  })
}

function CheckinForm({ challenge, userId, initialWorkout, limits, done }) {
  const allWorkouts = useStore(s => s.S?.workouts)
  const workouts = useMemo(() => workoutsToday(allWorkouts || [], challenge), [allWorkouts, challenge])
  const initial = workouts.some(workout => workout.id === initialWorkout) ? initialWorkout : ''
  const action = useAction()
  const submit = event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const file = fields.get('photo')
    const shareWithGroup = fields.has('share')
    const workoutId = fields.get('workout')
    action.run(async () => {
      if (!file?.size) throw new Error('Escolha uma foto para fazer o check-in.')
      const photo = await prepareChallengePhoto(file, limits)
      if (useStore.getState().user?.id !== userId) throw new Error('A conta mudou. Escolha a foto novamente.')
      return post('/checkin', { id: challenge.id, photo, shareWithGroup, ...(workoutId ? { workoutId } : {}) })
    }, () => done('Check-in enviado para validação.'))
  }
  return <form className="card" onSubmit={submit}>
    <h2>Check-in de hoje · {dateLabel(challenge.today)}</h2>
    <Field label="Foto da atividade"><input className="field" name="photo" type="file" accept="image/*" required disabled={action.busy} /></Field>
    {workouts.length > 0 && <Field label="Vincular treino registrado (opcional)">
      <select className="field" name="workout" defaultValue={initial} disabled={action.busy}>
        <option value="">Sem vincular treino</option>
        {workouts.map(workout => <option key={workout.id} value={workout.id}>{workout.name || 'Treino registrado'}</option>)}
      </select>
    </Field>}
    <p className="intg-lead">Você e quem organiza o desafio podem ver a foto.</p>
    <label className="row" style={{ alignItems: 'start', marginBottom: 14 }}>
      <input type="checkbox" name="share" disabled={action.busy} />
      <span>Mostrar a foto aos participantes após a aprovação</span>
    </label>
    <Problem>{action.error}</Problem>
    <Button type="submit" variant="primary" disabled={action.busy}>{action.busy ? 'Enviando…' : 'Enviar check-in'}</Button>
  </form>
}

function CheckinPhoto({ challengeId, checkinId, maxBytes, name }) {
  const [photo, setPhoto] = useState(null)
  useEffect(() => {
    let active = true
    let url
    apiBlob(path('/photo', { id: challengeId, checkinId }), { expectSize: maxBytes }).then(blob => {
      if (!active) return
      url = URL.createObjectURL(new Blob([blob], { type: 'image/png' }))
      setPhoto({ url })
    }).catch(error => { if (active) setPhoto({ error }) })
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [challengeId, checkinId, maxBytes])
  if (!photo) return <p role="status">Carregando foto…</p>
  if (photo.error) return <Problem>{message(photo.error, 'Não foi possível abrir a foto.')}</Problem>
  return <img src={photo.url} alt={`Foto do check-in de ${name}`} style={{ display: 'block', maxWidth: '100%', maxHeight: '55vh', borderRadius: 8, marginTop: 12 }} />
}

function CheckinEntry({ entry, challenge, own, showing, toggle, done, maxBytes }) {
  const action = useAction()
  const [rejecting, setRejecting] = useState(false)
  const identity = { id: challenge.id, checkinId: entry.id }
  const review = (status, reason) => action.run(() => post('/review', { ...identity, status, ...(reason ? { reason } : {}) }),
    () => done(status === 'approved' ? 'Check-in aprovado.' : 'Check-in rejeitado.'))
  const reject = event => {
    event.preventDefault()
    review('rejected', String(new FormData(event.currentTarget).get('reason')).trim())
  }
  const withdraw = () => confirmSheet({
    title: 'Retirar o check-in?', message: 'A foto e a pontuação deste envio serão removidas.',
    confirmText: 'Retirar', cancelText: 'Cancelar', danger: true,
    onConfirm: () => action.run(() => post('/withdraw', identity), () => done('Check-in retirado.')),
  })
  const name = own ? 'Você' : person(entry.user)
  const canReview = challenge.isOrganizer && entry.status === 'pending'
  return <article className="card">
    <h3>{name}</h3>
    <p className="intg-lead">{dateLabel(entry.day)} · {STATUS[entry.status]}</p>
    {(own || challenge.isOrganizer) && <p className="muted">
      {entry.shareWithGroup && entry.status === 'approved' ? 'Foto compartilhada no grupo' : 'Foto restrita ao participante e à organização'}
    </p>}
    {entry.reason && <p style={{ overflowWrap: 'anywhere' }}>Motivo da rejeição · {entry.reason}</p>}
    <div className="row" style={{ flexWrap: 'wrap' }}>
      <Button type="button" variant="tinted" aria-expanded={showing} onClick={toggle}>{showing ? 'Fechar foto' : 'Ver foto'}</Button>
      {canReview && <>
        <Button type="button" variant="tinted" disabled={action.busy} onClick={() => review('approved')}>Aprovar</Button>
        <Button type="button" variant="ghost" disabled={action.busy} aria-expanded={rejecting} onClick={() => setRejecting(v => !v)}>Rejeitar</Button>
      </>}
      {own && <Button type="button" variant="danger" disabled={action.busy} onClick={withdraw}>Retirar check-in</Button>}
    </div>
    {showing && <CheckinPhoto challengeId={challenge.id} checkinId={entry.id} maxBytes={maxBytes} name={person(entry.user)} />}
    {canReview && rejecting && <form onSubmit={reject} style={{ marginTop: 12 }}>
      <Field label="Motivo da rejeição"><TextArea name="reason" maxLength={240} rows={2} required /></Field>
      <Button type="submit" variant="danger" disabled={action.busy}>Confirmar rejeição</Button>
    </form>}
    <Problem>{action.error}</Problem>
  </article>
}

function MoreCheckins({ id, offset, append }) {
  const action = useAction()
  return <>
    <Problem>{action.error}</Problem>
    <Button type="button" disabled={action.busy} onClick={() => action.run(() => api(path('/detail', { id, offset })), append)}>
      {action.busy ? 'Carregando…' : 'Ver mais check-ins'}
    </Button>
  </>
}

function GoalProgressCard({ title, goal, progress, hint, achieved, children }) {
  const titleId = useId()
  return <section className="card" aria-labelledby={titleId}>
    <h2 id={titleId}>{title}</h2>
    {progress && <>
      <p>{goalNumber.format(progress.completedDays)} de {validDaysLabel(goal)}</p>
      <progress aria-labelledby={titleId} value={progress.completedDays} max={goal} style={{ width: '100%', accentColor: 'var(--acc)' }} />
      <p className="small muted">{progress.reached ? achieved : hint}</p>
    </>}
    {children}
  </section>
}

function IndividualGoal({ challenge, progress, done }) {
  const [editing, setEditing] = useState(false)
  const action = useAction()
  const canEdit = challenge.isOrganizer && challenge.phase !== 'ended'
  if (!progress && !canEdit) return null
  const limit = Math.min(daysInPeriod(challenge), challenge.collectiveGoalDays)
  const save = individualGoalDays => action.run(() => api(path('/individual-goal'), {
    method: 'PATCH', body: JSON.stringify({ id: challenge.id, individualGoalDays }),
  }), () => done(individualGoalDays === null ? 'Meta individual removida.' : 'Meta individual salva.'))
  const submit = event => {
    event.preventDefault()
    save(Number(new FormData(event.currentTarget).get('individualGoalDays')))
  }
  return <GoalProgressCard title={progress ? 'Sua meta no desafio' : 'Meta individual'} goal={challenge.individualGoalDays} progress={progress}
    hint="Cada dia com check-in aprovado conta para sua meta." achieved="Você atingiu sua meta no desafio.">
    {canEdit && (editing ? <form onSubmit={submit}>
      <Field label="Dias válidos por participante">
        <TextField name="individualGoalDays" type="number" min={1} max={limit} step={1} inputMode="numeric" required defaultValue={challenge.individualGoalDays} />
      </Field>
      <p className="intg-lead">Você pode propor até {validDaysLabel(limit)} por participante.</p>
      <Problem>{action.error}</Problem>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <Button type="submit" variant="primary" disabled={action.busy}>Salvar meta individual</Button>
        {challenge.individualGoalDays && <Button type="button" variant="ghost" disabled={action.busy} onClick={() => save(null)}>Remover meta individual</Button>}
        <Button type="button" variant="ghost" disabled={action.busy} onClick={() => setEditing(false)}>Cancelar</Button>
      </div>
    </form> : <Button type="button" variant="ghost" onClick={() => setEditing(true)}>{challenge.individualGoalDays ? 'Editar meta individual' : 'Definir meta individual'}</Button>)}
  </GoalProgressCard>
}

function ChallengePanel({ current, userId, workout, limits, invite, saveInvite, done, close, notify }) {
  const { challenge, ranking, collectiveProgress, individualProgress } = current
  const [feed, setFeed] = useState({ checkins: current.checkins, next: current.nextOffset })
  const [photo, setPhoto] = useState(null)
  const action = useAction()
  const ownTodayStatus = current.ownTodayStatus ??
    feed.checkins.find(entry => entry.user.id === userId && entry.day === challenge.today)?.status
  const canCheckin = challenge.phase === 'open' && (!ownTodayStatus || ownTodayStatus === 'rejected')
  const append = page => setFeed(previous => {
    const merged = new Map(previous.checkins.map(entry => [entry.id, entry]))
    for (const entry of page.checkins) merged.set(entry.id, entry)
    return { checkins: [...merged.values()], next: page.nextOffset }
  })
  const actionLabel = challenge.isOrganizer ? 'Excluir desafio' : 'Sair do desafio'
  const leave = () => confirmSheet({
    title: actionLabel + '?', confirmText: actionLabel, cancelText: 'Cancelar', danger: true,
    message: challenge.isOrganizer ? 'O grupo, as fotos e a classificação serão apagados.' : 'Seus check-ins e sua pontuação serão removidos do grupo.',
    onConfirm: () => action.run(() => challenge.isOrganizer ? api(path('', { id: challenge.id }), { method: 'DELETE' }) : post('/leave', { id: challenge.id }),
      () => close(challenge.isOrganizer ? 'Desafio excluído.' : 'Você saiu do desafio.')),
  })
  return <>
    <section className="card" aria-label="Sobre o desafio">
      <p className="muted">{PHASE[challenge.phase]} · {members(challenge.memberCount)}</p>
      <ChallengeRules challenge={challenge} />
    </section>
    {challenge.collectiveGoalDays && collectiveProgress && <GoalProgressCard title="Meta coletiva" goal={challenge.collectiveGoalDays}
      progress={collectiveProgress} hint="Cada participante pode somar um dia válido por dia do desafio." achieved="A turma atingiu a meta." />}
    {challenge.collectiveGoalDays && <IndividualGoal challenge={challenge} progress={individualProgress} done={done} />}
    {challenge.isOrganizer && challenge.phase !== 'ended' && <InviteTools challenge={challenge} invite={invite} save={saveInvite} notify={notify} busy={action.busy} />}
    {canCheckin && limits && <CheckinForm challenge={challenge} userId={userId} initialWorkout={workout} limits={limits} done={done} />}
    {challenge.phase === 'open' && ownTodayStatus === 'pending' && <p className="intg-intro">Seu check-in de hoje aguarda revisão.</p>}
    {challenge.phase === 'open' && ownTodayStatus === 'approved' && <p className="intg-intro">Seu check-in de hoje foi aprovado.</p>}
    <section aria-labelledby="challenge-ranking-title">
      <h2 className="sec" id="challenge-ranking-title">Ranking</h2>
      <p className="intg-intro">Cada dia com check-in aprovado vale um ponto. Participantes empatados dividem a posição.</p>
      <Section>
        {ranking.map(entry => <Row key={entry.user.id} title={`${entry.rank}º · ${entry.user.id === userId ? 'Você' : person(entry.user)}`} value={points(entry.points)} />)}
      </Section>
    </section>
    <section aria-labelledby="challenge-feed-title" style={{ marginBottom: 22 }}>
      <h2 className="sec" id="challenge-feed-title">Check-ins</h2>
      {!feed.checkins.length && <p className="intg-intro">Nenhum check-in para mostrar.</p>}
      {feed.checkins.map(entry => <CheckinEntry key={entry.id} entry={entry} challenge={challenge}
        own={entry.user.id === userId} showing={photo === entry.id} toggle={() => setPhoto(old => old === entry.id ? null : entry.id)}
        done={done} maxBytes={limits?.photoBytes ?? 1024 * 1024} />)}
      {feed.next !== null && <MoreCheckins key={feed.next} id={challenge.id} offset={feed.next} append={append} />}
    </section>
    <Problem>{action.error}</Problem>
    <Button type="button" variant="danger" disabled={action.busy} onClick={leave}>{actionLabel}</Button>
  </>
}

function ChallengeDetail({ id, userId, workout, index, invite, saveInvite, close, notify, refreshIndex }) {
  const [revision, setRevision] = useState(0)
  const detail = useRequest(path('/detail', { id }), revision)
  const refresh = () => setRevision(n => n + 1)
  const done = text => {
    notify(text)
    refresh()
  }
  return <>
    {detail.loading && <p role="status">Carregando desafio…</p>}
    <Problem>{detail.error && message(detail.error, 'Não foi possível carregar o desafio.')}</Problem>
    <Problem>{index.error && detail.data && 'Não foi possível carregar os limites de envio da foto.'}</Problem>
    {detail.error && <Button type="button" onClick={refresh}>Tentar novamente</Button>}
    {index.error && detail.data && <Button type="button" onClick={refreshIndex}>Recarregar limites</Button>}
    {detail.data && <>
      <header className="hdr"><div><h1>{detail.data.challenge.title}</h1></div>
        <Button type="button" variant="ghost" onClick={refresh}>Atualizar</Button>
      </header>
      <ChallengePanel key={revision} current={detail.data} userId={userId} workout={workout} limits={index.data?.limits}
        invite={invite} saveInvite={saveInvite} done={done} close={close} notify={notify} />
    </>}
  </>
}

function ChallengesForUser({ userId }) {
  const [params, setParams] = useSearchParams()
  const code = params.get('convite')
  const id = params.get('id')
  const workout = params.get('treino')
  const [revision, setRevision] = useState(0)
  const [notice, setNotice] = useState('')
  const [createdInvite, setCreatedInvite] = useState(null)
  const index = useRequest(BASE, revision)
  const refreshIndex = () => setRevision(n => n + 1)
  const open = ({ challenge, invite }) => {
    if (invite) setCreatedInvite({ id: challenge.id, invite })
    if (invite || code) refreshIndex()
    setNotice('')
    setParams({ id: challenge.id, ...(workout ? { treino: workout } : {}) }, { replace: !!code })
  }
  const close = text => {
    setCreatedInvite(null)
    setNotice(text)
    refreshIndex()
    setParams({}, { replace: true })
  }
  return <>
    {(code || !id) && <header className="hdr"><div><h1>Desafios em grupo</h1></div></header>}
    {(id || code) && <div className="row" style={{ flexWrap: 'wrap', marginBottom: 12 }}>
      <Link className="btn plain" to={workout ? PAGE + '?' + new URLSearchParams({ treino: workout }) : PAGE}>
        <Icon name="chevronLeft" /><span>Meus desafios</span>
      </Link>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {code ? <InvitePreview key={code} code={code} open={open} /> : id
      ? <ChallengeDetail key={id} id={id} userId={userId} workout={workout} index={index} refreshIndex={refreshIndex}
        invite={createdInvite?.id === id && createdInvite.invite} saveInvite={invite => setCreatedInvite({ id, invite })}
        close={close} notify={setNotice} />
      : <ChallengeIndex index={index} open={open} preview={convite => { setNotice(''); setParams({ convite }) }} retry={refreshIndex} />}
  </>
}

export default function BudBoostChallenges() {
  const userId = useStore(s => s.user?.id)
  if (userId) return <ChallengesForUser key={userId} userId={userId} />
  return <p role="status">Entre na sua conta BudBoost para ver os desafios.</p>
}
