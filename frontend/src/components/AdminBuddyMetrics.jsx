import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { fmtNum } from '../lib/format.js'
import { Button } from './ui.jsx'

const PATH = '/api/admin/buddy-metrics'
const UNAVAILABLE = 'Amostra insuficiente ou dados indisponíveis.'
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const percent = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 })
const count = value => Number.isSafeInteger(value) && value >= 0
const validTime = value => count(value) && Number.isFinite(new Date(value).getTime())

function validReport(report) {
  if (!validTime(report?.generatedAt) || !validTime(report.from) || report.from > report.generatedAt || typeof report.partial !== 'boolean') return false
  const { usage, usefulness } = report
  return (usage === null || (count(usage?.conversationsStarted) && count(usage.repliesCompleted))) &&
    (usefulness === null || (count(usefulness?.rated) && count(usefulness.useful) && usefulness.useful <= usefulness.rated))
}

function Results({ report }) {
  const { usage, usefulness, partial } = report
  const generated = new Date(report.generatedAt)
  const from = new Date(report.from)
  return <>
    <p className="adm-hint" role="status">Dados gerados em <time dateTime={generated.toISOString()}>{date.format(generated)}</time>.</p>
    <p className="adm-hint">Janela de 30 dias desde <time dateTime={from.toISOString()}>{date.format(from)}</time>.</p>
    {partial && <p className="adm-result">Dados parciais. Alguns registros ficaram fora da consulta.</p>}
    <h3 style={{ margin: '12px 0 4px' }}>Uso do chat</h3>
    <p className="adm-lead">Uma conversa começa no primeiro envio ou após 30 minutos de intervalo. Estes totais consideram apenas o chat.</p>
    {usage === null ? <p className="small muted">{UNAVAILABLE}</p> : <dl style={{ margin: 0 }}>
      <div className="adm-kv"><dt className="k" style={{ flex: '1 1 0' }}>Conversas iniciadas</dt>
        <dd className="v" style={{ margin: 0, color: 'var(--acc-ink)' }}><strong>{fmtNum(usage.conversationsStarted)}</strong></dd></div>
      <div className="adm-kv"><dt className="k" style={{ flex: '1 1 0' }}>Respostas concluídas no chat</dt>
        <dd className="v" style={{ margin: 0, color: 'var(--acc-ink)' }}><strong>{fmtNum(usage.repliesCompleted)}</strong></dd></div>
    </dl>}
    <h3 style={{ margin: '12px 0 4px' }}>Respostas úteis</h3>
    <p className="adm-lead">As avaliações voluntárias incluem respostas do chat e análises de progresso.</p>
    {usefulness === null ? <p className="small muted" style={{ marginBottom: 0 }}>{UNAVAILABLE}</p>
      : <p className="small" style={{ marginBottom: 0 }}>
        {usefulness.rated === 0 ? '0 respostas avaliadas'
          : <><strong style={{ color: 'var(--acc-ink)' }}>{percent.format(usefulness.useful / usefulness.rated)}</strong>
            {' · '}{fmtNum(usefulness.useful)} {usefulness.useful === 1 ? 'positiva' : 'positivas'} em {fmtNum(usefulness.rated)} {usefulness.rated === 1 ? 'avaliação' : 'avaliações'}</>}
      </p>}
  </>
}

export default function AdminBuddyMetrics() {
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
      if (!validReport(report)) throw new Error('Invalid Buddy metrics')
      if (request.current === token) setState({ kind: 'ready', report })
    } catch (error) {
      if (request.current !== token) return
      const denied = error?.status === 401 || error?.status === 403
      setState({ kind: 'error', message: denied ? 'A consulta está disponível para o proprietário.' : 'Não foi possível carregar os indicadores do Buddy. Tente novamente.' })
    } finally {
      if (request.current === token) request.current = null
    }
  }

  const busy = state.kind === 'loading'
  return <section className="card" lang="pt-BR" aria-labelledby={heading}>
    <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
      <h2 id={heading} style={{ margin: 0 }}>Indicadores do Buddy</h2>
      <Button type="button" size="sm" icon="reset" onClick={load} disabled={busy}>
        {state.kind === 'initial' ? 'Consultar indicadores do Buddy' : 'Consultar novamente'}
      </Button>
    </div>
    <p className="adm-lead">Uso do chat e avaliações agregadas dos últimos 30 dias.</p>
    {busy && <p className="adm-hint" role="status">Consultando indicadores…</p>}
    {state.kind === 'error' && <p className="adm-result bad" role="alert">{state.message}</p>}
    {state.kind === 'ready' && <Results report={state.report} />}
  </section>
}
