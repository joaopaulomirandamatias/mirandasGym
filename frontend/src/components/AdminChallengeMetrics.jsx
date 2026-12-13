import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { fmtNum } from '../lib/format.js'
import { Button } from './ui.jsx'

const PATH = '/api/admin/challenge-metrics'
const SMALL_SAMPLE = 'Amostra insuficiente'
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const count = value => Number.isSafeInteger(value) && value >= 0
const optionalCount = value => value === null || count(value)

function validReport(report) {
  if (!count(report?.generatedAt) || !Number.isFinite(new Date(report.generatedAt).getTime())) return false
  const { participation, completion, rejectedPhotos, engagement, returnAfterNotice } = report
  const validParticipation = participation === null || (count(participation?.memberships) &&
    count(participation.joinedByInvite) && participation.joinedByInvite <= participation.memberships &&
    count(participation.withApprovedCheckin) && participation.withApprovedCheckin <= participation.memberships)
  const validCompletion = completion === null || (count(completion?.eligible) && count(completion.reached) &&
    completion.reached <= completion.eligible)
  const validReturn = returnAfterNotice === undefined || returnAfterNotice === null ||
    (count(returnAfterNotice.eligible) && count(returnAfterNotice.returned) && returnAfterNotice.returned <= returnAfterNotice.eligible)
  return validParticipation && validCompletion && validReturn && optionalCount(rejectedPhotos) && optionalCount(engagement?.replies) &&
    optionalCount(engagement?.encouragements) && optionalCount(engagement?.peopleWithMutes)
}

function Metric({ label, value }) {
  return <div className="adm-kv" style={{ alignItems: 'baseline' }}>
    <dt className="k" style={{ flex: '1 1 0', minWidth: 0 }}>{label}</dt>
    <dd className="v" style={{ margin: 0, maxWidth: '44%' }}>
      {value === null ? <span className="muted">{SMALL_SAMPLE}</span>
        : <strong style={{ color: 'var(--acc-ink)' }}>{typeof value === 'number' ? fmtNum(value) : value}</strong>}
    </dd>
  </div>
}

function Results({ report }) {
  const { participation, completion, rejectedPhotos, engagement, returnAfterNotice } = report
  const generated = new Date(report.generatedAt)
  return <>
    <p className="adm-hint" role="status">Dados gerados em <time dateTime={generated.toISOString()}>{date.format(generated)}</time>.</p>
    <h3 style={{ margin: '12px 0 4px' }}>Participação</h3>
    <p className="adm-lead">Uma conta pode participar de vários desafios. Cada vínculo atual com pelo menos um check-in aprovado conta uma vez.</p>
    {participation === null ? <p className="small muted">{SMALL_SAMPLE}</p> : <dl style={{ margin: 0 }}>
      <Metric label="Participações" value={participation.memberships} />
      <Metric label="Entradas por convite mantidas" value={participation.joinedByInvite} />
      <Metric label="Participações com check-in aprovado" value={participation.withApprovedCheckin} />
    </dl>}

    <h3 style={{ margin: '12px 0 4px' }}>Conclusão e revisão</h3>
    <p className="adm-lead">A conclusão considera os desafios encerrados que tinham meta coletiva.</p>
    <dl style={{ margin: 0 }}>
      <Metric label="Metas coletivas atingidas" value={completion === null ? null : `${fmtNum(completion.reached)} de ${fmtNum(completion.eligible)}`} />
      <Metric label="Fotos rejeitadas atualmente" value={rejectedPhotos} />
    </dl>

    <h3 style={{ margin: '12px 0 4px' }}>Conversas e incentivos</h3>
    <p className="adm-lead">As interações refletem as publicações atuais. Cada pessoa que silenciou um colega conta uma vez, mesmo em vários desafios.</p>
    <dl style={{ margin: 0 }}>
      <Metric label="Respostas publicadas" value={engagement.replies} />
      <Metric label="Incentivos em publicações" value={engagement.encouragements} />
      <Metric label="Pessoas que silenciaram colegas" value={engagement.peopleWithMutes} />
    </dl>

    {returnAfterNotice !== undefined && <>
      <h3 style={{ margin: '12px 0 4px' }}>Retorno após abrir aviso</h3>
      <p className="adm-lead">Das aberturas dos últimos 30 dias, entram as janelas completas de sete dias. Uma janela tem retorno quando houve um check-in aprovado no mesmo desafio nesse prazo.</p>
      <dl style={{ margin: 0 }}>
        <Metric label="Janelas com retorno" value={returnAfterNotice === null ? null
          : `${fmtNum(returnAfterNotice.returned)} de ${fmtNum(returnAfterNotice.eligible)}`} />
      </dl>
    </>}
  </>
}

export default function AdminChallengeMetrics() {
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
      if (!validReport(report)) throw new Error('Invalid challenge metrics')
      if (request.current === token) setState({ kind: 'ready', report })
    } catch (error) {
      if (request.current !== token) return
      const denied = error?.status === 401 || error?.status === 403
      setState({ kind: 'error', message: denied ? 'A consulta está disponível para o proprietário.' : 'Não foi possível carregar os indicadores. Tente novamente.' })
    } finally {
      if (request.current === token) request.current = null
    }
  }

  const busy = state.kind === 'loading'
  return <section className="card" lang="pt-BR" aria-labelledby={heading}>
    <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
      <h2 id={heading} style={{ margin: 0 }}>Indicadores dos Desafios</h2>
      <Button type="button" size="sm" icon="reset" onClick={load} disabled={busy}>
        {state.kind === 'initial' ? 'Consultar indicadores' : 'Consultar novamente'}
      </Button>
    </div>
    <p className="adm-lead">Retrato atual da participação, das metas e das interações. Resultados de amostras pequenas ficam ocultos.</p>
    {busy && <p className="adm-hint" role="status">Consultando indicadores…</p>}
    {state.kind === 'error' && <p className="adm-result bad" role="alert">{state.message}</p>}
    {state.kind === 'ready' && <Results report={state.report} />}
  </section>
}
