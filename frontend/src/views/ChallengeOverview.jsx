import { useMemo, useState } from 'react'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'
import { shiftMonth } from '../lib/challenges.js'
import './challenge-overview.css'

const DAY = 86400000
const phaseNames = { upcoming: 'Agendado', open: 'Em andamento', ended: 'Encerrado' }
const number = new Intl.NumberFormat('pt-BR')
const shortDate = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const monthDate = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' })
const longDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'full', timeZone: 'UTC' })
const week = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom']
const weekFull = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado', 'Domingo']
const activityLegend = [
  { level: 'untimed', label: 'Sem duração' },
  { level: 'short', label: 'Abaixo de 30 min' },
  { level: 'medium', label: '30 a 59 min' },
  { level: 'long', label: '60 min ou mais' },
]
const milestones = [
  { image: 'dias7', title: '7 dias de treino', target: 7 },
  { image: 'dias15', title: '15 dias de treino', target: 15 },
  { image: 'dias30', title: '30 dias de treino', target: 30 },
  { image: 'horas10', title: '10 horas de treino', target: 36000, time: true },
]

function durationLabel(seconds) {
  const minutes = Math.floor(seconds / 60)
  if (seconds > 0 && minutes === 0) return 'Menos de 1 min'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours === 0) return `${number.format(minutes)} min`
  return rest ? `${number.format(hours)} h ${rest} min` : `${number.format(hours)} h`
}

function activityLevel(seconds) {
  if (seconds >= 3600) return 'long'
  if (seconds >= 1800) return 'medium'
  return seconds > 0 ? 'short' : 'untimed'
}

function Metric({ label, value, icon }) {
  return <div className="challenge-metric">
    <dt><Icon name={icon} />{label}</dt><dd>{value}</dd>
  </div>
}

export function ChallengeHero({ challenge, personal, canCheckin, status, formOpen, openCheckin, refresh }) {
  const { title, today, startDate, endDate, phase, memberCount } = challenge
  const start = Date.parse(startDate)
  const end = Date.parse(endDate)
  const todayTime = Date.parse(today)
  const totalDays = (end - start) / DAY + 1
  const elapsed = Math.max(0, Math.min(totalDays, (todayTime - start) / DAY + 1))
  const remaining = phase === 'upcoming' ? (start - todayTime) / DAY : Math.max(0, (end - todayTime) / DAY)
  return <header className="challenge-hero">
    <div className="challenge-hero-top">
      <span className="challenge-phase"><Icon name="trophy" />{phaseNames[phase]}</span>
      <button type="button" className="challenge-refresh" onClick={refresh}>Atualizar</button>
    </div>
    <h1>{title}</h1>
    <p className="challenge-period">
      <time dateTime={startDate}>{shortDate.format(start)}</time> a <time dateTime={endDate}>{shortDate.format(end)}</time>
      {' · '}{number.format(memberCount)} {memberCount === 1 ? 'participante' : 'participantes'}
    </p>
    <progress className="challenge-period-track" aria-label="Período do desafio" max={totalDays} value={elapsed} />
    <dl className="challenge-metrics">
      <Metric label="Sua posição" value={personal ? `${personal.rank}º` : '–'} icon="medal" />
      <Metric label="Seus dias válidos" value={number.format(personal?.points ?? 0)} icon="checkCircle" />
      <Metric label={phase === 'upcoming' ? 'Dias para começar' : 'Dias restantes'} value={number.format(remaining)} icon="clock" />
    </dl>
    {canCheckin && <Button type="button" variant="primary" icon="camera" onClick={openCheckin} aria-expanded={formOpen} aria-controls="challenge-checkin-form">
      {status === 'rejected' ? 'Refazer check-in' : 'Fazer check-in'}
    </Button>}
    {phase === 'open' && status === 'pending' && <p className="challenge-today"><Icon name="clock" />Seu check-in de hoje aguarda revisão.</p>}
    {phase === 'open' && status === 'approved' && <p className="challenge-today"><Icon name="checkCircle" />Seu check-in de hoje foi aprovado.</p>}
  </header>
}

export function ChallengeRanking({ ranking, userId, withTeams }) {
  return <section className="card challenge-card" aria-labelledby="challenge-ranking-title">
    <h2 id="challenge-ranking-title">{withTeams ? 'Ranking individual' : 'Ranking do desafio'}</h2>
    <p className="intg-lead">Cada dia com check-in aprovado vale um ponto. Empates dividem a posição.</p>
    <ol className="challenge-ranks">
      {ranking.map(({ user, rank, points }) => {
        const self = user.id === userId
        return <li key={user.id} className={self ? 'challenge-rank-self' : undefined}>
          <span className="challenge-rank-position" aria-label={`${rank}ª posição`}>{rank}º</span>
          <span>{self ? <strong>Você</strong> : user.name || 'Participante'}</span>
          <span className="challenge-rank-points">{number.format(points)} {points === 1 ? 'dia válido' : 'dias válidos'}</span>
        </li>
      })}
    </ol>
  </section>
}

export function ChallengeGroupStats({ stats }) {
  if (!stats) return null
  return <section className="card challenge-card" aria-labelledby="challenge-group-stats">
    <h2 id="challenge-group-stats">Atividade do grupo</h2>
    <dl className="challenge-metrics challenge-stats">
      <Metric label="Check-ins aprovados" value={number.format(stats.approvedCheckins)} icon="checkCircle" />
      <Metric label="Dias com atividade" value={number.format(stats.activeDays)} icon="calendar" />
      <Metric label="Participantes ativos" value={number.format(stats.activeMembers)} icon="chart" />
    </dl>
  </section>
}

function longestStreak(days) {
  let last = 0
  let streak = 0
  let longest = 0
  for (const day of days) {
    const time = Date.parse(day)
    streak = time - last === DAY ? streak + 1 : 1
    longest = Math.max(longest, streak)
    last = time
  }
  return longest
}

function Milestones({ days, seconds }) {
  return <section className="card challenge-card" aria-labelledby="challenge-milestones">
    <h2 id="challenge-milestones">Conquistas do desafio</h2>
    <ul className="challenge-badges">
      {milestones.map(({ image, title, target, time }) => {
        const value = time ? seconds : days
        const unlocked = value >= target
        const status = time ? `${durationLabel(value)} de 10 h` : `${number.format(value)} de ${target} dias`
        return <li key={image} data-unlocked={unlocked}>
          <img src={`./challenge-badges/${image}.webp`} alt="" loading="lazy" width="56" height="56" />
          <div>
            <strong>{title}</strong>
            <span>{unlocked ? 'Conquistado' : status}</span>
            {!unlocked && <progress value={value} max={target} aria-label={title} />}
          </div>
        </li>
      })}
    </ul>
  </section>
}

export function ChallengeCalendar({ challenge, approvedDays = [], approvedActivity = [] }) {
  const { today, startDate, endDate } = challenge
  const firstMonth = startDate.slice(0, 7)
  const lastMonth = endDate.slice(0, 7)
  const todayMonth = today.slice(0, 7)
  const initial = todayMonth < firstMonth ? firstMonth : todayMonth > lastMonth ? lastMonth : todayMonth
  const [month, setMonth] = useState(initial)
  const [selectedDay, setSelectedDay] = useState(null)
  const approved = useMemo(() => new Set(approvedDays), [approvedDays])
  const durations = useMemo(() => new Map(approvedActivity.filter(item => approved.has(item.day) && item.durationSeconds > 0)
    .map(item => [item.day, item.durationSeconds])), [approved, approvedActivity])
  const start = Date.parse(month + '-01')
  const offset = (new Date(start).getUTCDay() + 6) % 7
  const dates = (Date.parse(shiftMonth(month, 1) + '-01') - start) / DAY
  const daysThisMonth = approvedDays.filter(day => day.startsWith(month + '-')).length
  const totalSeconds = [...durations.values()].reduce((sum, seconds) => sum + seconds, 0)
  const selected = selectedDay?.startsWith(month + '-') && approved.has(selectedDay) ? selectedDay : null
  const selectedDuration = durations.get(selected)
  return <><section className="card challenge-card challenge-calendar" aria-labelledby="challenge-calendar-title">
    <h2 id="challenge-calendar-title">Mapa de treino</h2>
    <dl className="challenge-metrics challenge-stats">
      <Metric label="Dias aprovados" value={number.format(approvedDays.length)} icon="checkCircle" />
      <Metric label="Melhor sequência" value={`${number.format(longestStreak(approvedDays))} d`} icon="flame" />
      <Metric label="Tempo registrado" value={durationLabel(totalSeconds)} icon="clock" />
    </dl>
    <div className="challenge-calendar-heading">
      <button type="button" aria-label="Mês anterior" disabled={month <= firstMonth} onClick={() => setMonth(m => shiftMonth(m, -1))}><Icon name="chevronLeft" /></button>
      <h3 aria-live="polite">{monthDate.format(start)}</h3>
      <button type="button" aria-label="Próximo mês" disabled={month >= lastMonth} onClick={() => setMonth(m => shiftMonth(m, 1))}><Icon name="chevronRight" /></button>
    </div>
    <div className="challenge-calendar-grid" role="group" aria-label="Calendário de dias aprovados">
      {week.map((day, index) => <abbr key={day} title={weekFull[index]}>{day}</abbr>)}
      {Array.from({ length: offset }, (_, i) => <span key={`blank-${i}`} aria-hidden="true" />)}
      {Array.from({ length: dates }, (_, i) => {
        const day = `${month}-${String(i + 1).padStart(2, '0')}`
        const valid = approved.has(day)
        const seconds = durations.get(day)
        const outside = day < startDate || day > endDate
        const detail = valid ? `Check-in aprovado · ${seconds ? durationLabel(seconds) : 'Sem duração registrada'}` : ''
        const label = longDate.format(Date.parse(day))
        const todayMark = day === today ? 'date' : undefined
        if (valid) return <button key={day} type="button" className="challenge-day-approved"
          data-level={activityLevel(seconds)} aria-current={todayMark} aria-pressed={day === selected}
          title={detail} aria-label={`${label}, ${detail}`} onClick={() => setSelectedDay(day)}>
          <time dateTime={day}>{i + 1}</time><Icon name="check" />
        </button>
        return <time key={day} dateTime={day} aria-current={todayMark}
          className={outside ? 'challenge-day-outside' : undefined}
          title={outside ? 'Fora do período do desafio' : undefined} aria-label={label}>{i + 1}</time>
      })}
    </div>
    <ul className="challenge-legend" aria-label="Duração de treino nos dias aprovados">
      {activityLegend.map(({ level, label }) => <li key={level}><span data-level={level} />{label}</li>)}
    </ul>
    <p className="challenge-calendar-note" aria-live="polite"><Icon name="checkCircle" />
      {selected
        ? `${shortDate.format(Date.parse(selected))} · ${selectedDuration ? durationLabel(selectedDuration) : 'Check-in aprovado sem duração registrada'}`
        : `${number.format(daysThisMonth)} ${daysThisMonth === 1 ? 'dia aprovado no mês' : 'dias aprovados no mês'}`}
    </p>
  </section>
  <Milestones days={approvedDays.length} seconds={totalSeconds} /></>
}
