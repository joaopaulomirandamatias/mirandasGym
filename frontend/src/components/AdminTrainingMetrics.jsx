import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { fmtDateRange, fmtNum } from '../lib/format.js'
import { Button } from './ui.jsx'

const PATH = '/api/admin/training-metrics'
const SMALL_SAMPLE = 'Amostra insuficiente'
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const utcDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC', hourCycle: 'h23' })
const percent = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 })
const seconds = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 })
const count = value => Number.isSafeInteger(value) && value >= 0
const validTime = value => count(value) && Number.isFinite(new Date(value).getTime())
const isoDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
const registrationMethods = [['password', 'Senha'], ['passkey', 'Chave de acesso'], ['oidc', 'Provedor de identidade']]
const syncOutcomes = [
  ['completed', 'Concluídas'], ['conflicts', 'Conflitos de revisão'], ['rejected', 'Rejeitadas'],
  ['unavailable', 'Indisponíveis'], ['interrupted', 'Interrompidas'],
]
const recoverySources = [
  ['offline', 'Após voltar a conexão'], ['backup', 'Cópia de segurança'], ['serverCopy', 'Cópia anterior do servidor'],
]
const reminderCounts = [
  ['unique', 'Ocorrências enviadas', 'Cada ocorrência com pelo menos um envio aceito.'],
  ['duplicates', 'Envios extras', 'Destinos aceitos além do primeiro na mesma ocorrência, inclusive na opção de receber em todos os dispositivos.'],
  ['sameBrowser', 'Envios no mesmo navegador', 'Parte dos envios extras aceitos para o mesmo navegador identificado na mesma ocorrência.'],
  ['prevented', 'Envios evitados', 'Outros cadastros de push que o servidor deixou de contatar quando o envio ao navegador preferido foi aceito.'],
]

function validRate(rate, result) {
  return rate === null || (count(rate?.eligible) && rate.eligible >= 3 && count(rate[result]) && rate[result] <= rate.eligible)
}

function validReport(report) {
  return validTime(report?.generatedAt) && typeof report.partial === 'boolean' &&
    validRate(report.activation, 'completed') && validRate(report.retention, 'returned') &&
    Array.isArray(report.weeklyActivity) && report.weeklyActivity.length === 4 &&
    report.weeklyActivity.every(week => isoDay(week?.from) && isoDay(week.to) && week.from <= week.to &&
      (week.activeAccounts === null || (count(week.activeAccounts) && week.activeAccounts >= 3)) &&
      (week.activeDays === null || (week.activeAccounts !== null && count(week.activeDays))))
}

const reportedRegistrationRate = value => count(value?.eligible) && value.eligible > 0 &&
  count(value.completed) && value.completed <= value.eligible

function validWindow(report, generatedAt) {
  return validTime(report?.from) && validTime(report.through) && report.from < report.through && report.through <= generatedAt
}

function UtcWindow({ from, through }) {
  return <p className="adm-hint">Período em UTC de <time dateTime={new Date(from).toISOString()}>{utcDate.format(from)}</time>{' '}
    a <time dateTime={new Date(through).toISOString()}>{utcDate.format(through)}</time>.</p>
}

function Registration({ report, generatedAt }) {
  const heading = useId()
  const periodKnown = validWindow(report, generatedAt)
  const total = report?.total
  const methods = registrationMethods.filter(([method]) => reportedRegistrationRate(report?.methods?.[method]))

  return <section aria-labelledby={heading} style={{ marginBottom: 16 }}>
    <h3 id={heading} style={{ margin: '0 0 4px' }}>Sucesso no cadastro</h3>
    <p className="adm-lead">O indicador considera as horas completas dos últimos 30 dias. O cadastro conta como concluído quando a conta é criada em até 15 minutos após o início.</p>
    {periodKnown ? <>
      <UtcWindow from={report.from} through={report.through} />
      <h4 style={{ margin: '0 0 4px' }}>Taxa geral</h4>
      {reportedRegistrationRate(total) ? <p className="small" style={{ margin: '0 0 12px' }}>
        <strong style={{ color: 'var(--acc-ink)' }}>{percent.format(total.completed / total.eligible)}</strong>
        {' · '}{fmtNum(total.completed)} de {fmtNum(total.eligible)} tentativas concluídas
      </p> : <p className="small muted" style={{ margin: '0 0 12px' }}>{SMALL_SAMPLE}</p>}
      {methods.length > 0 && <table className="reptable" aria-label="Sucesso no cadastro por método">
        <thead><tr>
          <th scope="col">Método</th><th scope="col">Conclusões</th><th scope="col" style={{ textAlign: 'end' }}>Taxa</th>
        </tr></thead>
        <tbody>{methods.map(([method, label]) => {
          const { completed, eligible } = report.methods[method]
          return <tr key={method}>
            <th scope="row" style={{ width: 'auto' }}>{label}</th>
            <td>{fmtNum(completed)} de {fmtNum(eligible)}</td>
            <td>{percent.format(completed / eligible)}</td>
          </tr>
        })}</tbody>
      </table>}
      <p className="adm-hint" style={{ marginBottom: 0 }}>Para provedor de identidade, a contagem começa em Criar conta. Acessos que reencontram uma conta já vinculada ficam fora da contagem. Métodos com amostra insuficiente ficam ocultos.</p>
    </> : <p className="small muted">Dados de cadastro indisponíveis.</p>}
  </section>
}

const durationUpperBound = value => value === null || (count(value) && value > 0 && value <= 120_000)

function validTiming(timing) {
  if (timing === null) return true
  if (!count(timing?.samples) || !timing.samples) return false
  const { p50UpperMs, p95UpperMs } = timing
  return durationUpperBound(p50UpperMs) && durationUpperBound(p95UpperMs) &&
    (p95UpperMs === null || (p50UpperMs !== null && p50UpperMs <= p95UpperMs))
}

function validSyncDirection(direction) {
  return validTiming(direction?.server) && validTiming(direction.device) &&
    (direction.outcomes === null || syncOutcomes.every(([key]) => count(direction.outcomes?.[key])))
}

function timingLabel(ms) {
  if (ms === null) return 'Acima de 120 s'
  return ms < 1000 ? `Até ${fmtNum(ms)} ms` : `Até ${seconds.format(ms / 1000)} s`
}

function SyncDirection({ title, description, data }) {
  const heading = useId()
  return <section aria-labelledby={heading} style={{ marginBottom: 14 }}>
    <h4 id={heading} style={{ margin: '0 0 4px' }}>{title}</h4>
    <p className="adm-lead">{description}</p>
    <table className="reptable" aria-label={`${title} por origem da medição`} style={{ tableLayout: 'fixed', overflowWrap: 'anywhere' }}>
      <thead><tr>
        <th scope="col">Origem</th><th scope="col">Amostras</th><th scope="col">Mediana</th>
        <th scope="col" aria-label="Percentil 95" style={{ textAlign: 'end' }}>P95</th>
      </tr></thead>
      <tbody>{[['Servidor', data.server], ['Dispositivo', data.device]].map(([label, timing]) => <tr key={label}>
        <th scope="row" style={{ width: 'auto' }}>{label}</th>
        {timing === null ? <td colSpan={3} style={{ whiteSpace: 'normal' }}>{SMALL_SAMPLE}</td> : <>
          <td>{fmtNum(timing.samples)}</td><td>{timingLabel(timing.p50UpperMs)}</td>
          <td style={{ whiteSpace: 'normal' }}>{timingLabel(timing.p95UpperMs)}</td>
        </>}
      </tr>)}</tbody>
    </table>
    {data.outcomes === null ? <p className="adm-hint">Desfechos indisponíveis nesta amostra.</p> : <>
      <h5 style={{ margin: '8px 0 0' }}>Desfechos</h5>
      <dl style={{ margin: 0 }}>
        {syncOutcomes.map(([field, label]) => <div key={field} className="adm-kv">
          <dt className="k" style={{ flex: '1 1 0' }}>{label}</dt><dd className="v" style={{ margin: 0 }}>{fmtNum(data.outcomes[field])}</dd>
        </div>)}
      </dl>
    </>}
  </section>
}

function Synchronization({ report, generatedAt }) {
  const heading = useId()
  const available = validWindow(report, generatedAt) && validSyncDirection(report.upload) && validSyncDirection(report.download)
  return <section aria-labelledby={heading} style={{ marginBottom: 16 }}>
    <h3 id={heading} style={{ margin: '0 0 4px' }}>Tempo de sincronização</h3>
    {available ? <>
      <UtcWindow from={report.from} through={report.through} />
      <p className="adm-lead">A apuração usa as horas completas dos últimos 30 dias. Ficam de fora as checagens de revisão e o intervalo entre editar offline e iniciar o envio.</p>
      <p className="adm-hint">O servidor mede o processamento. No dispositivo, o app informa o tempo das respostas que aceitou, incluindo a rede. Essa amostra pode ser menor. A mediana e o P95 indicam limites de faixa dos tempos bem-sucedidos.</p>
      <SyncDirection title="Envio confirmado" description="Mede os envios de perfil confirmados pelo servidor. Conflitos de revisão aparecem nos desfechos do servidor, sem entrar nos tempos de sucesso." data={report.upload} />
      <SyncDirection title="Recebimento de perfil" description="Considera o recebimento de perfil com dados para sincronizar." data={report.download} />
    </> : <p className="small muted">Dados de sincronização indisponíveis.</p>}
  </section>
}

function validRecoveryCounts(row) {
  return row === null || (count(row?.operations) && count(row.added) && count(row.updated) &&
    (row.operations === 0 ? row.added === 0 && row.updated === 0 : row.operations <= row.added + row.updated))
}

function Recovery({ report, generatedAt }) {
  const heading = useId()
  const available = validWindow(report, generatedAt) && recoverySources.every(([source]) => validRecoveryCounts(report[source]))
  return <section aria-labelledby={heading} style={{ marginBottom: 16 }}>
    <h3 id={heading} style={{ margin: '0 0 4px' }}>Registros recuperados</h3>
    {available ? <>
      <UtcWindow from={report.from} through={report.through} />
      <p className="adm-lead">Os últimos 30 dias fechados incluem treinos novos e alterações de conteúdo gravados no servidor após uma recuperação identificada pelo app.</p>
      <table className="reptable" aria-label="Registros recuperados por origem" style={{ tableLayout: 'fixed', overflowWrap: 'anywhere' }}>
        <thead><tr>
          <th scope="col" style={{ width: '36%' }}>Origem</th>
          <th scope="col" aria-label="Operações de recuperação">Envios</th>
          <th scope="col" aria-label="Treinos novos">Novos</th>
          <th scope="col" aria-label="Treinos atualizados" style={{ textAlign: 'end' }}>Edições</th>
        </tr></thead>
        <tbody>{recoverySources.map(([source, label]) => {
          const row = report[source]
          return <tr key={source}>
            <th scope="row" style={{ width: 'auto' }}>{label}</th>
            {row === null ? <td colSpan={3} style={{ whiteSpace: 'normal' }}>{SMALL_SAMPLE}</td> : <>
              <td>{fmtNum(row.operations)}</td><td>{fmtNum(row.added)}</td>
              <td style={{ whiteSpace: 'normal' }}>{fmtNum(row.updated)}</td>
            </>}
          </tr>
        })}</tbody>
      </table>
      <p className="adm-hint" style={{ marginBottom: 0 }}>A cópia de segurança inclui o espelho de emergência do app nativo. Uma operação pode recuperar vários treinos, e o mesmo treino pode aparecer em mais de uma operação.</p>
    </> : <p className="small muted">Dados de recuperação indisponíveis.</p>}
  </section>
}

function ReminderReliability({ report, generatedAt }) {
  const heading = useId()
  const range = { from: report?.window?.from, through: report?.window?.to }
  const counts = report?.counts
  const hasSameBrowser = counts != null && Object.hasOwn(counts, 'sameBrowser')
  const rows = reminderCounts.filter(([field]) => field !== 'sameBrowser' || hasSameBrowser)
  const available = validWindow(range, generatedAt) && (counts === null ||
    (rows.every(([key]) => count(counts?.[key])) && counts.unique >= 3 &&
      (!hasSameBrowser || counts.sameBrowser <= counts.duplicates)))
  return <section aria-labelledby={heading} style={{ marginBottom: 16 }}>
    <h3 id={heading} style={{ margin: '0 0 4px' }}>Lembretes duplicados</h3>
    {available ? <>
      <UtcWindow from={range.from} through={range.through} />
      <p className="adm-lead">O servidor mede o aceite pelo serviço de push do navegador. A exibição no aparelho fica fora da apuração.</p>
      {counts === null ? <p className="small muted">{SMALL_SAMPLE}</p> : <dl style={{ margin: 0 }}>
        {rows.map(([field, label, description]) => <div key={field} className="adm-kv" style={{ alignItems: 'baseline' }}>
          <dt className="k" style={{ flex: '1 1 0', minWidth: 0 }}>
            <strong style={{ color: 'var(--label)' }}>{label}</strong>
            <div className="adm-hint" style={{ margin: '3px 0 0' }}>{description}</div>
          </dt>
          <dd className="v" style={{ margin: 0, maxWidth: '44%', color: 'var(--acc-ink)' }}><strong>{fmtNum(counts[field])}</strong></dd>
        </div>)}
      </dl>}
    </> : <p className="small muted">Dados de lembretes indisponíveis.</p>}
  </section>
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
    {report.registration !== undefined && <Registration report={report.registration} generatedAt={report.generatedAt} />}
    {report.sync !== undefined && <Synchronization report={report.sync} generatedAt={report.generatedAt} />}
    {report.recovery !== undefined && <Recovery report={report.recovery} generatedAt={report.generatedAt} />}
    {report.reminderReliability !== undefined && <ReminderReliability report={report.reminderReliability} generatedAt={report.generatedAt} />}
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
    <p className="adm-lead">Métricas agregadas do BudBoost. Amostras pequenas ficam ocultas.</p>
    {busy && <p className="adm-hint" role="status">Consultando métricas…</p>}
    {state.kind === 'error' && <p className="adm-result bad" role="alert">{state.message}</p>}
    {state.kind === 'ready' && <Results report={state.report} />}
  </section>
}
