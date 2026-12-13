import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { fmtDateRange, fmtNum } from '../lib/format.js'
import { Button } from './ui.jsx'

const PATH = '/api/admin/training-metrics'
const SMALL_SAMPLE = 'Amostra insuficiente'
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const percent = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 })
const count = value => Number.isSafeInteger(value) && value >= 0
const isoDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))

function validRate(rate, result) {
  return rate === null || (count(rate?.eligible) && rate.eligible >= 3 && count(rate[result]) && rate[result] <= rate.eligible)
}

function validReport(report) {
  return count(report?.generatedAt) && Number.isFinite(new Date(report.generatedAt).getTime()) && typeof report.partial === 'boolean' &&
    validRate(report.activation, 'completed') && validRate(report.retention, 'returned') &&
    Array.isArray(report.weeklyActivity) && report.weeklyActivity.length === 4 &&
    report.weeklyActivity.every(week => isoDay(week?.from) && isoDay(week.to) && week.from <= week.to &&
      (week.activeAccounts === null || (count(week.activeAccounts) && week.activeAccounts >= 3)) &&
      (week.activeDays === null || (week.activeAccounts !== null && count(week.activeDays))))
}

function Rate({ title, explanation, value, result }) {
  return <div>
    <h3 style={{ margin: '0 0 4px' }}>{title}</h3>
    <p className="adm-lead">{explanation}</p>
    {value ? <p className="small" style={{ margin: '0 0 16px' }}>
      <strong style={{ color: 'var(--acc-ink)' }}>{percent.format(value[result] / value.eligible)}</strong>
      {' · '}{fmtNum(value[result])} de {fmtNum(value.eligible)} contas
    </p> : <p className="small muted" style={{ margin: '0 0 16px' }}>{SMALL_SAMPLE}</p>}
  </div>
}

function Results({ report }) {
  const generated = new Date(report.generatedAt)
  return <>
    <p className="adm-hint" role="status">Dados gerados em <time dateTime={generated.toISOString()}>{date.format(generated)}</time>.</p>
    {report.partial && <p className="adm-result">Dados parciais. Alguns registros ficaram fora da consulta.</p>}
    <Rate title="Ativação em 7 dias" value={report.activation} result="completed"
      explanation="Dos cadastros dos últimos 90 dias com sete dias completos de acompanhamento, quantos registraram o primeiro treino nesse prazo." />
    <Rate title="Retorno após 4 semanas" value={report.retention} result="returned"
      explanation="Entre as contas que ativaram e já completaram 35 dias, quantas registraram treino entre o 28º e o 34º dia após o cadastro." />
    <h3 style={{ margin: '0 0 4px' }}>Atividade semanal</h3>
    <p className="adm-lead">Quatro semanas completas em UTC. Cada conta soma um dia por data com treino registrado.</p>
    <table className="reptable" aria-label="Contas ativas e dias com treino por semana">
      <thead><tr>
        <th scope="col">Semana</th><th scope="col">Contas ativas</th><th scope="col" style={{ textAlign: 'end' }}>Dias com treino</th>
      </tr></thead>
      <tbody>{report.weeklyActivity.map(({ from, to, activeAccounts, activeDays }) => <tr key={from}>
        <th scope="row" style={{ width: 'auto' }}>{fmtDateRange(from, to, false, generated)}</th>
        {activeAccounts === null ? <td colSpan={2} style={{ whiteSpace: 'normal' }}>{SMALL_SAMPLE}</td> : <>
          <td>{fmtNum(activeAccounts)}</td>
          <td style={{ whiteSpace: 'normal' }}>{activeDays === null ? SMALL_SAMPLE : fmtNum(activeDays)}</td>
        </>}
      </tr>)}</tbody>
    </table>
    <p className="adm-hint" style={{ marginBottom: 0 }}>Treinos sem horário verificável podem contar nos dias com treino. As taxas de ativação e retorno usam treinos com horário verificável.</p>
  </>
}

export default function AdminTrainingMetrics() {
  const heading = useId()
  const request = useRef(null)
  const [state, setState] = useState({ kind: 'initial' })

  useEffect(() => () => { request.current = null }, [])

  const load = async () => {
    if (request.current) return
    const token = Symbol()
    request.current = token
    setState({ kind: 'loading' })
    try {
      const report = await api(PATH, { cache: 'no-store' })
      if (!validReport(report)) throw new Error('Invalid training metrics')
      if (request.current === token) setState({ kind: 'ready', report })
    } catch (error) {
      if (request.current !== token) return
      const denied = error?.status === 401 || error?.status === 403
      setState({ kind: 'error', message: denied ? 'A consulta está disponível para o proprietário.' : 'Não foi possível carregar as métricas. Tente novamente.' })
    } finally {
      if (request.current === token) request.current = null
    }
  }

  const busy = state.kind === 'loading'
  return <section className="card" lang="pt-BR" aria-labelledby={heading}>
    <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
      <h2 id={heading} style={{ margin: 0 }}>Como medir</h2>
      <Button type="button" size="sm" icon="reset" onClick={load} disabled={busy}>
        {state.kind === 'initial' ? 'Consultar métricas' : 'Consultar novamente'}
      </Button>
    </div>
    <p className="adm-lead">Métricas agregadas de ativação, retorno e atividade semanal. Os resultados aparecem para amostras de pelo menos três contas.</p>
    {busy && <p className="adm-hint" role="status">Consultando métricas…</p>}
    {state.kind === 'error' && <p className="adm-result bad" role="alert">{state.message}</p>}
    {state.kind === 'ready' && <Results report={state.report} />}
  </section>
}
