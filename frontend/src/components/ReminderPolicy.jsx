import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { browserDeviceId, preferredReminderBrowser, REMINDER_DAY_FIELDS, reminderDaysOf } from '../../../api/reminder-policy.js'
import { localTZ } from '../lib/format.js'
import { currentPushTestDevice } from '../lib/push.js'
import { useStore } from '../store/useStore.js'
import { Button, Row, Section, SelectRow, Switch } from './ui.jsx'

const DEFAULT_FROM = '22:00'
const DEFAULT_TO = '07:00'
const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const MAX_TIMER_MS = 2 ** 31 - 1
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const BRAZIL_ZONES = ['America/Sao_Paulo', 'America/Belem', 'America/Manaus', 'America/Rio_Branco', 'America/Noronha']
const FREQUENCIES = {
  workout: { title: 'Frequência do lembrete de treino', icon: 'calendar', hint: 'O lembrete depende do treino previsto no plano.' },
  nudge: { title: 'Frequência do incentivo', icon: 'bell', hint: 'O incentivo depende de um treino previsto que ficou pendente.' },
  checkin: { title: 'Frequência do check-in', icon: 'ruler', hint: 'O aviso depende de um check-in pendente.' },
}
const WEEKDAYS = [1, 2, 3, 4, 5]
const DAYS = [
  [1, 'Segunda-feira', 'Seg'], [2, 'Terça-feira', 'Ter'], [3, 'Quarta-feira', 'Qua'],
  [4, 'Quinta-feira', 'Qui'], [5, 'Sexta-feira', 'Sex'], [6, 'Sábado', 'Sáb'], [0, 'Domingo', 'Dom'],
]
const fullWeek = days => days?.length === 7
const weekdaysOnly = days => days?.length === WEEKDAYS.length && WEEKDAYS.every(day => days.includes(day))
const modeOf = days => !days || fullWeek(days) ? 'auto' : weekdaysOnly(days) ? 'weekdays' : 'chosen'

function frequencySummary(days) {
  const mode = modeOf(days)
  if (mode === 'auto') return 'Quando previsto'
  if (mode === 'weekdays') return 'Dias úteis'
  return DAYS.filter(([day]) => days.includes(day)).map(([, , short]) => short).join(' · ')
}

const pauseDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeStyle: 'short' })
const zoneSearch = {
  placeholder: 'Buscar fuso horário',
  emptyLabel: 'Nenhum fuso encontrado.',
  match: (option, query) => normalizeZoneName(option.label).includes(normalizeZoneName(query.trim())),
}

function normalizeZoneName(text) {
  return text.normalize('NFD').replace(/\p{Diacritic}/gu, '').replaceAll('_', ' ').toLowerCase()
}

function validZone(value) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false
  try { new Intl.DateTimeFormat('pt-BR', { timeZone: value }); return true }
  catch { return false }
}

const validClock = value => typeof value === 'string' && CLOCK_TIME.test(value)

function policyOf(stored, deviceZone) {
  const quiet = stored?.quiet
  const validInterval = validClock(quiet?.from) && validClock(quiet?.to) && quiet.from !== quiet.to
  const validTimeZone = validZone(quiet?.timeZone)
  const { pauseUntil } = stored || {}
  return {
    quiet: {
      on: quiet?.on === true && validInterval && validTimeZone,
      from: validInterval ? quiet.from : DEFAULT_FROM,
      to: validInterval ? quiet.to : DEFAULT_TO,
      timeZone: validTimeZone ? quiet.timeZone : deviceZone,
    },
    pauseUntil: Number.isSafeInteger(pauseUntil) && pauseUntil > 0 && pauseUntil <= 8.64e15 ? pauseUntil : null,
  }
}

function zoneOptions(deviceZone, selectedZone) {
  const available = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []
  const shortcuts = [selectedZone, deviceZone, ...BRAZIL_ZONES, 'UTC'].filter(validZone)
  return [...new Set([...shortcuts, ...available])].map(value => ({ value, label: value }))
}

function useActivePause(expires) {
  const [, update] = useState(0)
  const active = expires > Date.now() ? expires : null
  useEffect(() => {
    if (!active) return
    let timer
    const onTime = () => {
      const left = active - Date.now()
      if (left <= 0) update(n => n + 1)
      else timer = setTimeout(onTime, Math.min(left, MAX_TIMER_MS))
    }
    onTime()
    return () => clearTimeout(timer)
  }, [active])
  return active
}

export function ReminderDestination({ browserId, subscribed = false, verifyBrowser } = {}) {
  const userId = useStore(s => s.user?.id)
  const server = useStore(s => s.sync?.server)
  const preferred = useStore(s => preferredReminderBrowser(s.S))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const id = browserDeviceId(browserId)
  const canVerify = Boolean(verifyBrowser)
  const scope = useRef(null)
  const pending = useRef(null)

  useLayoutEffect(() => {
    scope.current = { userId, server }
    setBusy(false)
    setError('')
    return () => {
      scope.current = null
      pending.current?.unsubscribe()
      pending.current = null
    }
  }, [userId, server, id, subscribed, canVerify])

  if (!userId || (!id && !preferred)) return null
  const chosenHere = !!id && preferred === id
  const owns = (context, state) => !!context?.userId && scope.current === context && state.user?.id === context.userId &&
    state.sync?.server === context.server && !state.sync?.auth && !state.sync?.held && !state.tourSandbox
  const save = (context, value) => {
    const current = useStore.getState()
    if (!owns(context, current)) return
    current.update(s => { s.reminderPolicy = { ...s.reminderPolicy, preferredBrowserId: value } })
  }
  const choose = async () => {
    const context = scope.current
    const initial = useStore.getState()
    if (pending.current || !id || !subscribed || !verifyBrowser || !owns(context, initial)) return
    const original = preferredReminderBrowser(initial.S)
    const stamp = state => state.S?.edited?.['reminderPolicy.preferredBrowserId']
    const unchanged = state => preferredReminderBrowser(state.S) === original && stamp(state) === stamp(initial)
    const request = { unsubscribe: useStore.subscribe(state => {
      if (!owns(context, state)) settle()
      else if (!unchanged(state)) settle('O destino dos lembretes mudou. Confira a escolha atual.')
    }) }
    pending.current = request

    function settle(message) {
      if (pending.current !== request) return
      request.unsubscribe()
      pending.current = null
      setBusy(false)
      if (message) setError(message)
    }

    const isCurrent = () => {
      const current = useStore.getState()
      return pending.current === request && owns(context, current) && unchanged(current)
    }
    setError('')
    setBusy(true)
    try {
      const confirmed = await verifyBrowser(isCurrent)
      if (!isCurrent()) return
      if (browserDeviceId(confirmed?.deviceId) !== id || !confirmed?.endpoint) {
        setError('Ative as notificações deste navegador para escolhê-lo.')
        return
      }
      const current = await currentPushTestDevice()
      if (!isCurrent()) return
      if (current?.deviceId !== id || current?.endpoint !== confirmed.endpoint) {
        setError('A inscrição deste navegador mudou. Tente escolher o destino de novo.')
        return
      }
      request.unsubscribe()
      save(context, id)
    } catch {
      if (isCurrent()) setError('Não foi possível confirmar a inscrição deste navegador. Tente novamente.')
    } finally {
      settle()
    }
  }
  const status = chosenHere
    ? (subscribed ? 'Este navegador é o destino escolhido.' : 'Ative as notificações deste navegador para voltar a receber aqui.')
    : (preferred ? 'Outro navegador é o destino escolhido.' : 'Os lembretes seguem as configurações de cada dispositivo.')

  return <Section title="Destino dos lembretes" footer="Vale para treino, incentivo e check-in. Os apps recebem a escolha quando sincronizam com a conta.">
    <Row icon="globe" title="Navegador preferido" subtitle={<span role="status">{status}</span>} />
    {((id && subscribed && !chosenHere) || preferred) && <div className="intg-chips" role="group" aria-label="Escolher destino dos lembretes">
      {id && subscribed && !chosenHere && <Button type="button" variant="tinted" disabled={busy || !canVerify} aria-busy={busy} onClick={choose}>
        {busy ? 'Verificando…' : 'Receber só neste navegador'}
      </Button>}
      {preferred && <Button type="button" variant="ghost" disabled={busy} onClick={() => { setError(''); save(scope.current, null) }}>
        Receber em todos os dispositivos
      </Button>}
    </div>}
    {error && <p className="intg-problem" role="alert">{error}</p>}
  </Section>
}

function FrequencyEditor({ kind, days, close, save }) {
  const [mode, setMode] = useState(() => modeOf(days))
  const [chosen, setChosen] = useState(days || [])
  const id = useId()
  const empty = mode === 'chosen' && chosen.length === 0
  const toggleDay = day => setChosen(previous => previous.includes(day) ? previous.filter(value => value !== day) : [...previous, day])
  const submit = event => {
    event.preventDefault()
    if (empty) return
    const filtered = mode === 'weekdays' ? WEEKDAYS : DAYS.filter(([day]) => chosen.includes(day)).map(([day]) => day)
    save(mode === 'auto' || fullWeek(filtered) ? null : filtered)
  }
  return <form className="card" onSubmit={submit} aria-labelledby={id}>
    <h3 id={id}>{FREQUENCIES[kind].title}</h3>
    <p className="intg-lead">{FREQUENCIES[kind].hint} As ocorrências fora dos dias selecionados são puladas.</p>
    <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="intg-label">Dias de envio</legend>
      {[['auto', 'Quando previsto'], ['weekdays', 'Dias úteis (segunda a sexta)'], ['chosen', 'Escolher dias']].map(([value, label]) =>
        <label key={value} className="row" style={{ paddingBlock: 8 }}>
          <input type="radio" name={`frequency-${id}`} checked={mode === value} onChange={() => setMode(value)} />
          <span>{label}</span>
        </label>)}
    </fieldset>
    {mode === 'chosen' && <fieldset style={{ border: 0, padding: 0, margin: '12px 0 0' }}>
      <legend className="intg-label">Dias escolhidos</legend>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        {DAYS.map(([day, label]) => <label key={day} className="row" style={{ paddingBlock: 8 }}>
          <input type="checkbox" checked={chosen.includes(day)} onChange={() => toggleDay(day)} />
          <span>{label}</span>
        </label>)}
      </div>
      {empty && <p className="intg-problem" role="status">Selecione pelo menos um dia.</p>}
    </fieldset>}
    <div className="row" style={{ marginTop: 12, flexWrap: 'wrap' }}>
      <Button type="submit" variant="primary" disabled={empty}>Salvar frequência</Button>
      <Button type="button" variant="ghost" onClick={close}>Cancelar</Button>
    </div>
  </form>
}

function ReminderFrequency() {
  const stored = useStore(s => s.S.reminderPolicy)
  const update = useStore(s => s.update)
  const [editing, setEditing] = useState(null)
  const daysFor = kind => reminderDaysOf({ reminderPolicy: stored }, kind)
  const close = () => setEditing(null)
  const save = days => {
    const field = REMINDER_DAY_FIELDS[editing]
    update(s => { s.reminderPolicy = { ...s.reminderPolicy, [field]: days } })
    close()
  }
  return <>
    <Section title="Frequência dos lembretes">
      {Object.entries(FREQUENCIES).map(([kind, info]) => <Row key={kind} title={info.title} icon={info.icon}
        subtitle={frequencySummary(daysFor(kind))} accessory="chevron" onClick={() => setEditing(current => current === kind ? null : kind)} />)}
    </Section>
    {editing && <FrequencyEditor key={editing} kind={editing} days={daysFor(editing)} close={close} save={save} />}
  </>
}

function ReminderSchedulePolicy() {
  const stored = useStore(s => s.S.reminderPolicy)
  const update = useStore(s => s.update)
  const deviceZone = localTZ()
  const { quiet, pauseUntil } = policyOf(stored, deviceZone)
  const activePause = useActivePause(pauseUntil)
  const options = useMemo(() => quiet.on ? zoneOptions(deviceZone, quiet.timeZone) : [], [deviceZone, quiet.on, quiet.timeZone])
  const [hourError, setHourError] = useState(false)
  const [preview, setPreview] = useState(false)
  const previewId = useId()

  const saveQuiet = patch => {
    const current = policyOf(useStore.getState().S.reminderPolicy, deviceZone)
    const next = { ...current.quiet, ...patch }
    if (next.from === next.to) {
      setHourError(true)
      return
    }
    setHourError(false)
    update(s => { s.reminderPolicy = { ...s.reminderPolicy, ...current, quiet: next } })
  }
  const changeTime = name => event => {
    const value = event.currentTarget.value
    if (validClock(value)) saveQuiet({ [name]: value })
  }
  const savePause = value => update(s => {
    s.reminderPolicy = { ...s.reminderPolicy, ...policyOf(s.reminderPolicy, deviceZone), pauseUntil: value }
  })
  const untilTomorrow = () => {
    const tomorrow = new Date()
    tomorrow.setHours(24, 0, 0, 0)
    savePause(tomorrow.getTime())
  }
  const resume = () => savePause(null)

  return <Section title="Horário e pausa dos lembretes">
    <Row icon="moon" iconTint="var(--indigo)" title="Horário silencioso">
      <Switch checked={quiet.on} onChange={on => saveQuiet({ on })} aria-label="Horário silencioso" />
    </Row>
    {quiet.on && <>
      <Row icon="clock" title="Início do horário silencioso">
        <input type="time" className="timef" value={quiet.from} onChange={changeTime('from')} aria-label="Início do horário silencioso" />
      </Row>
      <Row icon="clock" title="Fim do horário silencioso" subtitle={quiet.from > quiet.to ? 'No dia seguinte' : undefined}>
        <input type="time" className="timef" value={quiet.to} onChange={changeTime('to')} aria-label="Fim do horário silencioso" />
      </Row>
      {hourError && <p className="intg-problem" role="alert">Escolha horários diferentes para o início e o fim.</p>}
      <SelectRow icon="globe" title="Fuso do horário silencioso" value={quiet.timeZone} options={options} stackedValue search={zoneSearch}
        onChange={timeZone => saveQuiet({ timeZone })} />
    </>}
    <Row icon={activePause ? 'bellSlash' : 'pause'} title="Pausa dos lembretes" subtitle={<span role="status">
      {activePause ? `Pausados até ${pauseDate.format(activePause)}` : 'Sem pausa ativa'}
    </span>} />
    <div className="intg-chips" role="group" aria-label="Controle da pausa">
      {activePause ? <Button type="button" variant="tinted" icon="play" onClick={resume}>Retomar lembretes</Button> : <>
        <Button type="button" variant="tinted" onClick={untilTomorrow}>Pausar até amanhã</Button>
        <Button type="button" variant="tinted" onClick={() => savePause(Date.now() + WEEK_MS)}>Pausar por 7 dias</Button>
      </>}
    </div>
    <Row icon="bell" title="Exemplo de lembrete">
      <Button type="button" variant="ghost" aria-expanded={preview} aria-controls={previewId} onClick={() => setPreview(open => !open)}>
        {preview ? 'Fechar prévia' : 'Ver prévia'}
      </Button>
    </Row>
    <div id={previewId} hidden={!preview} role="region" aria-label="Prévia do lembrete de treino">
      {preview && <Row icon="bell" iconTint="var(--acc-ink)" title="BudBoost · Lembrete de treino" subtitle="Seu treino de hoje está no plano. Abra o BudBoost para começar." />}
    </div>
  </Section>
}

export default function ReminderPolicy() {
  return <>
    <ReminderFrequency />
    <ReminderSchedulePolicy />
  </>
}
