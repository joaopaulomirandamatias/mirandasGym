import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { fundingLabels } from '../lib/buddy-funding.js'
import { fmtNum } from '../lib/format.js'
import { Button } from './ui.jsx'

const PATH = '/api/admin/buddy-metrics'
const UNAVAILABLE = 'Amostra insuficiente ou dados indisponíveis.'
const DAY_MS = 86_400_000
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const utcDay = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeZone: 'UTC' })
const percent = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 })
const usd = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 6 })
const count = value => Number.isSafeInteger(value) && value >= 0
const validTime = value => count(value) && Number.isFinite(new Date(value).getTime())
const optionalCount = value => value === null || count(value)
const money = micros => micros === null ? null : usd.format(micros / 1_000_000)
const WALLET_LABELS = new Map([
  ['manual', 'Créditos manuais'],
  ['individual', 'Assinatura individual'],
  ['individual-extra', 'Recargas individuais'],
  ['trainer', fundingLabels.trainer],
  ['trainer-extra', 'Recargas do Personal'],
  ['group', 'Assinatura de grupo'],
  ['group-extra', 'Recargas de grupo'],
  ['friends', fundingLabels.group],
])
const CREDIT_COLUMNS = [
  ['attempts', 'Pedidos'], ['matched', 'Conciliados'], ['pending', 'Pendentes'],
  ['discrepancies', 'Divergências'], ['unverifiable', 'Sem comprovação'],
]
const PROGRESS_COUNTS = [
  ['weeklyReaders', 'Aberturas do resumo semanal'],
  ['monthlyReaders', 'Aberturas do resumo mensal'],
  ['nextWorkoutStarters', 'Inícios pelo atalho'],
]
const DELIVERY_CHANNELS = [['push', 'Push no navegador'], ['email', 'E-mail'], ['whatsapp', 'WhatsApp']]
const DELIVERY_COUNTS = [
  ['optOutAccounts', 'Contas que desativaram'],
  ['attempted', 'Avisos com tentativa'],
  ['accepted', 'Avisos aceitos pelo serviço'],
  ['delivered', 'Entregas confirmadas'],
  ['duplicateAccepts', 'Aceites extras por duplicidade'],
]

function validCreditCounts(row) {
  return count(row?.attempts) && CREDIT_COLUMNS.every(([field]) => optionalCount(row[field]) &&
    (row[field] === null || row[field] <= row.attempts))
}

function validCost(cost) {
  if (cost === null) return true
  if (!count(cost?.attempts)) return false
  const { attempts, measuredAttempts, pricedAttempts, estimatedUsdMicros, tokens, conversations } = cost
  const within = value => value === null || (count(value) && value <= attempts)
  return within(measuredAttempts) && within(pricedAttempts) && optionalCount(estimatedUsdMicros) &&
    (tokens === null || (count(tokens?.input) && count(tokens.output) && optionalCount(tokens.cachedInput) && optionalCount(tokens.cacheWrite))) &&
    (conversations === null || (count(conversations?.closed) && optionalCount(conversations.priced) &&
      (conversations.priced === null || conversations.priced <= conversations.closed) && optionalCount(conversations.averageUsdMicros)))
}

function validReport(report) {
  if (!validTime(report?.generatedAt) || !validTime(report.from) || report.from > report.generatedAt || typeof report.partial !== 'boolean') return false
  const { usage, usefulness, pricingConfigured, cost } = report
  const validPricing = (pricingConfigured === undefined && cost === undefined) ||
    (typeof pricingConfigured === 'boolean' && validCost(cost))
  return (usage === null || (count(usage?.conversationsStarted) && count(usage.repliesCompleted))) &&
    (usefulness === null || (count(usefulness?.rated) && count(usefulness.useful) && usefulness.useful <= usefulness.rated)) && validPricing
}

function MetricValue({ label, value }) {
  return <div className="adm-kv" style={{ alignItems: 'baseline' }}>
    <dt className="k" style={{ flex: '1 1 0', minWidth: 0 }}>{label}</dt>
    <dd className="v" style={{ margin: 0, maxWidth: '44%' }}>
      {value === null ? <span className="muted">Indisponível</span>
        : <strong style={{ color: 'var(--acc-ink)' }}>{typeof value === 'number' ? fmtNum(value) : value}</strong>}
    </dd>
  </div>
}

function Cost({ cost, pricingConfigured }) {
  return <>
    <h3 style={{ margin: '12px 0 4px' }}>Custo estimado</h3>
    <p className="adm-lead">Os últimos 30 dias incluem chamadas do chat e das análises, mesmo quando falharam. A estimativa soma os valores registrados.</p>
    {!pricingConfigured && <p className="adm-hint">Novas chamadas ficam sem estimativa enquanto não houver tarifa configurada.</p>}
    {cost === null ? <p className="small muted">{UNAVAILABLE}</p> : <>
      <dl style={{ margin: 0 }}>
        <MetricValue label="Chamadas ao provedor" value={cost.attempts} />
        <MetricValue label="Com consumo registrado" value={cost.measuredAttempts} />
        <MetricValue label="Com custo registrado" value={cost.pricedAttempts} />
        <MetricValue label="Estimativa em dólares" value={money(cost.estimatedUsdMicros)} />
      </dl>
      {cost.tokens && <>
        <h4 style={{ margin: '12px 0 4px' }}>Consumo registrado em tokens</h4>
        <dl style={{ margin: 0 }}>
          <MetricValue label="Entrada" value={cost.tokens.input} />
          <MetricValue label="Saída" value={cost.tokens.output} />
          <MetricValue label="Entrada lida do cache" value={cost.tokens.cachedInput} />
          <MetricValue label="Gravados no cache" value={cost.tokens.cacheWrite} />
        </dl>
      </>}
      <h4 style={{ margin: '12px 0 4px' }}>Custo por conversa</h4>
      <p className="adm-lead">Conta conversas iniciadas na janela, com todas as solicitações finalizadas e pelo menos 30 minutos sem novo envio. A média inclui as conversas com custo registrado em todas as chamadas.</p>
      {cost.conversations === null ? <p className="small muted">{UNAVAILABLE}</p> : <dl style={{ margin: 0 }}>
        <MetricValue label="Conversas encerradas" value={cost.conversations.closed} />
        <MetricValue label="Com custo completo" value={cost.conversations.priced} />
        <MetricValue label="Custo médio estimado" value={money(cost.conversations.averageUsdMicros)} />
      </dl>}
    </>}
  </>
}

function CreditReconciliation({ report }) {
  const heading = useId()
  const totals = validCreditCounts(report) ? report : null
  const wallets = new Map()
  if (totals && Array.isArray(totals.wallets)) {
    for (const row of totals.wallets) {
      if (WALLET_LABELS.has(row?.wallet) && validCreditCounts(row)) wallets.set(row.wallet, row)
    }
  }

  return <>
    <h3 style={{ margin: '12px 0 4px' }}>Conciliação de créditos</h3>
    <p className="adm-lead">Compara os pedidos aceitos e monitorados de chat e análise com os registros de débito na janela do relatório.</p>
    {!totals ? <p className="small muted">{UNAVAILABLE}</p> : totals.attempts === 0
      ? <p className="small muted">Nenhum pedido para conciliar nesta janela.</p> : <>
        <dl style={{ margin: 0 }}>
          {CREDIT_COLUMNS.map(([field, label]) => <MetricValue key={field} label={label} value={totals[field]} />)}
        </dl>
        <p className="adm-hint">Sem comprovação reúne os pedidos com registros insuficientes para a conferência.</p>
        {wallets.size === 0 ? <p className="small muted">Detalhamento por carteira indisponível nesta janela.</p> : <>
          <h4 id={heading} style={{ margin: '12px 0 8px' }}>Por carteira</h4>
          <div role="region" aria-labelledby={heading} tabIndex={0} style={{ overflow: 'auto', maxWidth: '100%', overscrollBehaviorX: 'contain' }}>
            <table className="reptable" aria-labelledby={heading} style={{ minWidth: '34rem' }}>
              <thead><tr>
                <th scope="col">Carteira</th>
                {CREDIT_COLUMNS.map(([field, label]) => <th key={field} scope="col" style={{ textAlign: 'end' }}>{label}</th>)}
              </tr></thead>
              <tbody>{[...WALLET_LABELS].map(([wallet, label]) => {
                const row = wallets.get(wallet)
                if (!row) return null
                return <tr key={wallet}>
                  <th scope="row" style={{ width: 'auto' }}>{label}</th>
                  {CREDIT_COLUMNS.map(([field]) => <td key={field} style={{ textAlign: 'end' }}>
                    {row[field] === null ? 'Indisponível' : fmtNum(row[field])}
                  </td>)}
                </tr>
              })}</tbody>
            </table>
          </div>
        </>}
      </>}
  </>
}

function ProgressEngagement({ report, generatedAt }) {
  const heading = useId()
  const { from, through } = report ?? {}
  const validWindow = validTime(from) && validTime(through) && through <= generatedAt &&
    through - from === 30 * DAY_MS && through % DAY_MS === 0
  const lastDay = validWindow ? through - DAY_MS : null
  return <section aria-labelledby={heading}>
    <h3 id={heading} style={{ margin: '12px 0 4px' }}>Uso dos resumos de treino</h3>
    {validWindow ? <>
      <p className="adm-hint">30 dias completos em UTC, de <time dateTime={new Date(from).toISOString().slice(0, 10)}>{utcDay.format(from)}</time>{' '}
        a <time dateTime={new Date(lastDay).toISOString().slice(0, 10)}>{utcDay.format(lastDay)}</time>.</p>
      <p className="adm-lead">Cada conta é contada uma vez por indicador. Os inícios registram treinos que começaram pelo atalho Próximo passo, na Central.</p>
      <dl style={{ margin: 0 }}>
        {PROGRESS_COUNTS.map(([field, label]) => {
          const value = report[field]
          return <MetricValue key={field} label={label} value={count(value) && value >= 3 ? value : null} />
        })}
      </dl>
      <p className="adm-hint">Indicadores com menos de três contas ficam indisponíveis.</p>
    </> : <p className="small muted">Dados indisponíveis.</p>}
  </section>
}

function ProgressFollowThrough({ report, generatedAt }) {
  const heading = useId()
  const { from, through, eligible, returned } = report ?? {}
  const cohortEnd = (Math.floor(generatedAt / DAY_MS) - 7) * DAY_MS
  const validWindow = validTime(from) && validTime(through) && through === cohortEnd && through - from === 30 * DAY_MS
  const available = validWindow && count(eligible) && eligible >= 3 && count(returned) && returned <= eligible &&
    (returned === 0 || returned >= 3) && (returned === eligible || eligible - returned >= 3)
  return <section aria-labelledby={heading}>
    <h3 id={heading} style={{ margin: '12px 0 4px' }}>Treinos após abrir o resumo</h3>
    {available ? <>
      <p className="adm-hint">Primeira abertura por conta, de <time dateTime={new Date(from).toISOString().slice(0, 10)}>{utcDay.format(from)}</time>{' '}
        a <time dateTime={new Date(through - DAY_MS).toISOString().slice(0, 10)}>{utcDay.format(through - DAY_MS)}</time>, em UTC.</p>
      <p className="adm-lead"><strong>{fmtNum(returned)} de {fmtNum(eligible)} contas</strong> têm no histórico pelo menos um treino dos sete dias seguintes à abertura.</p>
    </> : <p className="small muted">{UNAVAILABLE}</p>}
  </section>
}

function DeliveryChannel({ channel, title, row }) {
  const heading = useId()
  const cost = row?.costPerDelivery
  const hasCost = channel !== 'push' && count(row?.delivered) && row.delivered > 0 &&
    count(cost?.averageMicros) && (cost.currency === 'USD' || cost.currency === 'BRL')
  const price = hasCost ? (cost.currency === 'USD' ? usd : brl).format(cost.averageMicros / 1_000_000) : null
  return <section aria-labelledby={heading} style={{ minWidth: 0, border: '1px solid var(--sep)', borderRadius: 'var(--r)', padding: 10, overflowWrap: 'anywhere' }}>
    <h4 id={heading} style={{ margin: '0 0 6px' }}>{title}</h4>
    <dl style={{ margin: 0 }}>
      {DELIVERY_COUNTS.map(([field, label]) => {
        const supported = channel !== 'push' || (field !== 'delivered' && field !== 'duplicateAccepts')
        const value = row?.[field]
        return <MetricValue key={field} label={label} value={supported && count(value) ? value : null} />
      })}
      <MetricValue label="Custo médio por entrega" value={price} />
    </dl>
  </section>
}

function ProgressDelivery({ report, generatedAt }) {
  const heading = useId()
  const { from, through, channels } = report ?? {}
  const cutoff = Math.floor(generatedAt / DAY_MS) * DAY_MS
  const available = validTime(from) && validTime(through) && through === cutoff && through - from === 30 * DAY_MS &&
    channels && typeof channels === 'object' && !Array.isArray(channels)
  return <section aria-labelledby={heading}>
    <h3 id={heading} style={{ margin: '12px 0 4px' }}>Avisos de resumo por canal</h3>
    {available ? <>
      <p className="adm-hint">30 dias completos em UTC, de <time dateTime={new Date(from).toISOString().slice(0, 10)}>{utcDay.format(from)}</time>{' '}
        a <time dateTime={new Date(through - DAY_MS).toISOString().slice(0, 10)}>{utcDay.format(through - DAY_MS)}</time>.</p>
      <p className="adm-lead">O push informa o aceite do serviço. E-mail e WhatsApp também podem confirmar a entrega.</p>
      <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 17rem), 1fr))' }}>
        {DELIVERY_CHANNELS.map(([channel, title]) => <DeliveryChannel key={channel} channel={channel} title={title} row={channels[channel]} />)}
      </div>
    </> : <p className="small muted">{UNAVAILABLE}</p>}
  </section>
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
    {report.progressEngagement !== undefined && <ProgressEngagement report={report.progressEngagement} generatedAt={report.generatedAt} />}
    {report.progressEngagement?.followThrough !== undefined && <ProgressFollowThrough report={report.progressEngagement.followThrough} generatedAt={report.generatedAt} />}
    {report.progressDelivery !== undefined && <ProgressDelivery report={report.progressDelivery} generatedAt={report.generatedAt} />}
    {report.cost !== undefined && <Cost cost={report.cost} pricingConfigured={report.pricingConfigured} />}
    {report.creditReconciliation !== undefined && <CreditReconciliation report={report.creditReconciliation} />}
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
