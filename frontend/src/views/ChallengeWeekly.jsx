import { useId, useRef } from 'react'
import { Button } from '../components/ui.jsx'
import ChallengeCheckinActions, { canEncourage } from './ChallengeCheckinActions.jsx'
import './challenge-weekly.css'

const dayMs = 86_400_000
const dateLabel = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const dateWithYear = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
const number = new Intl.NumberFormat('pt-BR')

function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null
}

export function validChallengeWeek(value) {
  return calendarDate(value)?.getUTCDay() === 1 ? value : null
}

export function challengeWeekOf(value) {
  const day = calendarDate(value)
  return day ? new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * dayMs).toISOString().slice(0, 10) : null
}

const addDays = (value, days) => new Date(calendarDate(value).getTime() + days * dayMs).toISOString().slice(0, 10)
const pageCursor = (value, current) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value) && value !== current ? value : null

export function ChallengeDebut() {
  return <span className="tag acc challenge-debut">Estreia no desafio</span>
}

export default function ChallengeWeekly({ challengeId, currentWeek, weekStart, ended, endWeek, result, selectWeek, openCheckin, openFeed,
  cursor, selectPage, retry, onReaction, reactionUpdates }) {
  const titleId = useId()
  const heading = useRef(null)
  if (!weekStart) return null
  const weekEnd = addDays(weekStart, 6)
  const { data, error, loading } = result
  const recap = data?.weekStart === weekStart && data.weekEnd === weekEnd && Array.isArray(data.checkins) &&
    Number.isSafeInteger(data.totalCheckins) && data.totalCheckins >= 0 ? data : null
  const checkins = recap?.checkins.filter(row => typeof row?.checkinId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(row.checkinId) &&
    calendarDate(row.day) && row.day >= weekStart && row.day <= weekEnd).slice(0, 10) ?? []
  const total = recap?.totalCheckins
  const dateFrom = (weekStart.slice(0, 4) === weekEnd.slice(0, 4) ? dateLabel : dateWithYear).format(calendarDate(weekStart))
  const previous = validChallengeWeek(recap?.previousWeekStart)
  const next = validChallengeWeek(recap?.nextWeekStart)
  const newer = pageCursor(recap?.previousCursor, cursor)
  const older = pageCursor(recap?.nextCursor, cursor)
  const missingPage = Boolean(cursor && recap && !checkins.length)
  const resetPage = Boolean(cursor && (loading || !recap || missingPage))
  const cannotRetry = cursor ? [400, 401, 403, 404, 410].includes(error?.status) : error?.status === 400
  const navigatePage = value => {
    heading.current?.focus()
    selectPage(value)
  }

  return <section className="card challenge-card challenge-weekly" aria-labelledby={titleId}>
    <header className="challenge-weekly-heading">
      <div>
        <h2 id={titleId} tabIndex={-1} ref={heading}>Resumo semanal</h2>
        <p aria-live="polite"><time dateTime={weekStart}>{dateFrom}</time> a <time dateTime={weekEnd}>{dateWithYear.format(calendarDate(weekEnd))}</time></p>
      </div>
      <div className="challenge-weekly-navigation" role="group" aria-label="Navegar entre semanas">
        <Button type="button" variant="ghost" icon="chevronLeft" aria-label="Semana anterior" disabled={!previous || previous >= weekStart}
          onClick={() => selectWeek(previous)} />
        <Button type="button" variant="ghost" icon="chevronRight" aria-label="Próxima semana" disabled={!next || next <= weekStart}
          onClick={() => selectWeek(next)} />
      </div>
    </header>
    <div className="challenge-social-actions">
      <Button type="button" variant="tinted" onClick={openFeed}>Abrir feed</Button>
      {currentWeek && currentWeek !== weekStart && <Button type="button" variant="ghost" onClick={() => selectWeek(currentWeek)}>Ver semana atual</Button>}
      {endWeek && ended && weekStart > endWeek && !previous &&
        <Button type="button" variant="ghost" onClick={() => selectWeek(endWeek)}>Ver semana do encerramento</Button>}
    </div>
    {loading && <p className="small muted" role="status">{cursor ? 'Carregando publicações da semana…' : 'Carregando resumo da turma…'}</p>}
    {!loading && !recap && <>
      <p className="intg-problem" role="alert">{cursor ? 'Não foi possível abrir esta página de publicações.'
        : error?.status === 400 ? 'Essa semana não está disponível neste desafio.' : 'Não foi possível abrir o resumo da semana.'}</p>
      {!cannotRetry && <Button type="button" variant="ghost" onClick={retry}>{cursor ? 'Tentar página novamente' : 'Tentar resumo novamente'}</Button>}
    </>}
    {missingPage && <p className="small muted" role="status">Nenhuma publicação disponível nesta página.</p>}
    {resetPage && <div className="challenge-weekly-pages" role="group" aria-label="Navegar entre publicações da semana">
      <Button type="button" variant="ghost" onClick={() => navigatePage(null)}>Voltar às mais recentes</Button>
    </div>}
    {recap && <>
      {recap.hasCollectiveMilestone === true && <p className="challenge-weekly-milestone">A turma atingiu a meta coletiva nesta semana.</p>}
      {total === 0 && !missingPage && recap.hasCollectiveMilestone !== true && <p className="muted">Nenhum destaque nesta semana.</p>}
      {total > 0 && <p>{number.format(total)} {total === 1 ? 'check-in compartilhado' : 'check-ins compartilhados'}</p>}
      {checkins.length > 0 && <ul className="challenge-weekly-entries" aria-label="Check-ins compartilhados da semana">
        {checkins.map(({ checkinId, user, day, debut, myReaction }) => {
          const name = user?.name || 'Participante'
          return <li key={checkinId}>
            <div className="challenge-weekly-person">
              <strong>{name}</strong><time className="small muted" dateTime={day}>{dateLabel.format(calendarDate(day))}</time>
              {debut === true && <ChallengeDebut />}
            </div>
            {canEncourage(challengeId, checkinId, myReaction)
              ? <ChallengeCheckinActions challengeId={challengeId} checkinId={checkinId} myReaction={myReaction}
                  reactionUpdate={reactionUpdates?.get(checkinId)} name={name}
                  onComments={() => openCheckin(checkinId, weekStart)} onReaction={onReaction} />
              : <Button type="button" variant="ghost" trailingIcon="chevronRight" aria-label={'Abrir check-in de ' + name}
                  onClick={() => openCheckin(checkinId, weekStart)}>Abrir check-in</Button>}
          </li>
        })}
      </ul>}
      {checkins.length > 0 && (newer || older) && <div className="challenge-weekly-pages" role="group" aria-label="Navegar entre publicações da semana">
        {newer && <Button type="button" variant="ghost" icon="chevronLeft" onClick={() => navigatePage(newer)}>Publicações mais recentes</Button>}
        {older && <Button type="button" variant="ghost" trailingIcon="chevronRight" onClick={() => navigatePage(older)}>Publicações mais antigas</Button>}
      </div>}
      {checkins.length > 0 && total > checkins.length && <p className="small muted" role="status">{cursor || newer || older
        ? `${number.format(checkins.length)} ${checkins.length === 1 ? 'publicação' : 'publicações'} nesta página.`
        : `Mostrando os ${number.format(checkins.length)} mais recentes.`}</p>}
    </>}
  </section>
}
