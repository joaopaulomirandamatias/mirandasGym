import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api.js'
import { localTZ } from '../lib/format.js'
import { useStore } from '../store/useStore.js'
import { Button, TextField } from './ui.jsx'
import './BuddyProgressEmailSettings.css'

const ENDPOINT = '/api/buddy/progress/email'
const CHOICES = ['weekly', 'monthly', 'both']
const CADENCES = {
  off: ['Envio desativado', 'Delivery off'],
  weekly: ['Semanal', 'Weekly'],
  monthly: ['Mensal', 'Monthly'],
  both: ['Semanal e mensal', 'Weekly and monthly'],
}
const CODE = /^[A-Za-z0-9_-]{22}$/
const MASKED = /^.…@.…$/u
const VERIFICATION_ID = /^[a-f0-9]{64}$/
const EMPTY = { settings: null, cadence: 'weekly', includeTotals: false, code: '', busy: false, problem: '' }
const REBIND_ERRORS = new Set([
  'buddy-progress-email-required', 'buddy-progress-email-changed', 'buddy-progress-email-verification-required',
])
const emailUnavailable = error => error?.status === 404 && error.data?.code === 'buddy-progress-email-unavailable'

function readSettings(value) {
  if (typeof value?.verified !== 'boolean' || typeof value.cadence !== 'string' || !Object.hasOwn(CADENCES, value.cadence) ||
      !(value.emailMasked === null || (typeof value.emailMasked === 'string' && MASKED.test(value.emailMasked))) ||
      (value.verified && value.emailMasked === null) ||
      (value.cadence === 'off' ? value.timeZone !== null : !value.verified || typeof value.timeZone !== 'string' || !value.timeZone)) {
    throw new Error('Invalid progress email settings')
  }
  const { emailMasked, verified, cadence, timeZone, includeTotals, verificationId } = value
  const expiresAt = value.expiresAt
  return {
    emailMasked, verified, cadence, timeZone,
    ...(!verified && emailMasked && Number.isSafeInteger(expiresAt) && expiresAt > 0 && expiresAt <= 8.64e15 && { expiresAt }),
    ...(typeof verificationId === 'string' && VERIFICATION_ID.test(verificationId) && { verificationId }),
    ...(typeof includeTotals === 'boolean' && { includeTotals: verified && cadence !== 'off' && includeTotals }),
  }
}

export default function BuddyProgressEmailSettings({ userId, pt, monthlyAllowed = true, onUnavailable }) {
  const heading = useId()
  const field = useId()
  const totalsLabel = useId()
  const totalsHelp = useId()
  const server = useStore(state => state.sync?.server)
  const account = useStore(state => state.user?.id)
  const [revision, reload] = useState(0)
  const [view, setView] = useState(EMPTY)
  const ownsView = Boolean(userId) && account === userId && view.userId === userId && view.server === server
  const { settings, cadence, includeTotals, code, busy, problem } = ownsView ? view : EMPTY
  const expiresAt = settings?.expiresAt
  const session = useRef(null)
  const pending = useRef(null)
  const requestButton = useRef(null)
  const focusRequestAfterCancel = useRef(false)
  const label = key => CADENCES[key][pt ? 0 : 1]
  const statusLabel = cadence => {
    if (!monthlyAllowed && cadence === 'monthly') return pt ? 'Mensal pausado no plano Grátis' : 'Monthly delivery paused on the Free plan'
    if (!monthlyAllowed && cadence === 'both') return pt
      ? 'Semanal ativo · Mensal pausado no plano Grátis'
      : 'Weekly delivery on · Monthly delivery paused on the Free plan'
    return label(cadence)
  }
  const selectedCadence = monthlyAllowed ? cadence : 'weekly'
  const change = patch => setView(previous => ({ ...previous, ...patch }))

  useEffect(() => {
    const ownsSession = state => Boolean(userId) && state.user?.id === userId && state.sync?.server === server
    let active = ownsSession(useStore.getState())
    let loadingAgain = false
    const isCurrent = () => active && ownsSession(useStore.getState())
    const unsubscribe = useStore.subscribe(state => {
      if (!ownsSession(state)) {
        if (active) setView(EMPTY)
        active = false
      } else if (!active && !loadingAgain) {
        loadingAgain = true
        reload(value => value + 1)
      }
    })
    session.current = isCurrent
    const initial = { ...EMPTY, userId, server }
    setView(initial)
    if (isCurrent()) api(ENDPOINT).then(readSettings).then(result => {
      if (isCurrent()) setView({
        ...initial, settings: result, cadence: result.cadence === 'off' ? 'weekly' : result.cadence,
        includeTotals: result.includeTotals === true,
      })
    }).catch(error => {
      if (!isCurrent()) return
      setView({ ...initial, problem: 'load' })
      if (emailUnavailable(error)) onUnavailable?.()
    })
    return () => { active = false; unsubscribe() }
  }, [userId, server, revision, onUnavailable])

  useEffect(() => {
    if (busy || !focusRequestAfterCancel.current) return
    focusRequestAfterCancel.current = false
    requestButton.current?.focus()
  }, [busy])

  async function save(action, method, path = ENDPOINT, body) {
    const isCurrent = session.current
    if (!settings || !isCurrent?.() || pending.current === isCurrent) return
    pending.current = isCurrent
    change({ busy: true, problem: '' })
    try {
      const response = await api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) })
      if (!isCurrent()) return
      const result = readSettings(response)
      if (action === 'clear' && !result.verified && !result.expiresAt) focusRequestAfterCancel.current = true
      change({
        settings: result,
        cadence: result.cadence === 'off' ? cadence : result.cadence,
        includeTotals: result.includeTotals === true,
        code: '',
      })
    } catch (error) {
      if (!isCurrent()) return
      if (emailUnavailable(error)) onUnavailable?.()
      const reason = error?.data?.code
      const invalidCode = reason === 'buddy-progress-email-code-invalid'
      const uncertain = !error?.status || error.status >= 500
      if (REBIND_ERRORS.has(reason)) {
        change({ settings: null, includeTotals: false, code: '' })
        try {
          const result = readSettings(await api(ENDPOINT))
          if (isCurrent()) change({
            settings: result,
            cadence: result.cadence === 'off' ? 'weekly' : result.cadence,
            includeTotals: result.includeTotals === true,
            problem: result.emailMasked ? 'rebind' : '',
          })
        } catch (readError) {
          if (isCurrent()) {
            change({ settings: null, problem: 'load' })
            if (emailUnavailable(readError)) onUnavailable?.()
          }
        }
      } else if (error?.status === 401) {
        change({ settings: null, includeTotals: false, code: '', problem: 'sign-in' })
      } else if (action === 'request' && uncertain) {
        change({ problem: 'request' })
        try {
          const result = readSettings(await api(ENDPOINT))
          if (isCurrent()) change({ settings: result, problem: result.verified ? '' : 'request' })
        } catch (readError) {
          if (isCurrent() && emailUnavailable(readError)) onUnavailable?.()
        }
      } else if (action === 'confirm' && (invalidCode || uncertain)) {
        const problem = invalidCode ? 'code' : 'confirm'
        change({ problem })
        try {
          const result = readSettings(await api(ENDPOINT))
          if (!isCurrent()) return
          const sameAddressMask = result.emailMasked === settings.emailMasked
          const sameAttempt = sameAddressMask && settings.verificationId && result.verificationId === settings.verificationId
          if (result.verified && !sameAttempt) {
            change({ settings: null, cadence: 'weekly', includeTotals: false, code: '', problem: 'confirm-refresh' })
          } else if (result.verified) {
            change({ settings: result, cadence: result.cadence === 'off' ? 'weekly' : result.cadence,
              includeTotals: result.includeTotals === true, code: '', problem: '' })
          } else if (!sameAddressMask || (result.verificationId && settings.verificationId && !sameAttempt)) {
            change({ settings: result, cadence: 'weekly', includeTotals: false, code: '', problem: result.emailMasked ? 'rebind' : '' })
          } else {
            change({ settings: result })
          }
        } catch (readError) {
          if (isCurrent() && emailUnavailable(readError)) onUnavailable?.()
        }
      } else {
        change({ problem: error?.status === 429 ? 'throttle'
          : invalidCode ? 'code'
          : action })
      }
    } finally {
      if (pending.current === isCurrent) pending.current = null
      if (isCurrent()) change({ busy: false })
    }
  }

  const errors = {
    load: pt ? 'Não foi possível carregar a preferência de e-mail.' : 'Could not load your email preference.',
    request: expiresAt
      ? (pt ? 'Não foi possível confirmar o envio. Se você recebeu o código, ainda pode usá-lo.' : 'We could not confirm that the email was sent. If you received the code, you can still use it.')
      : (pt ? 'Não foi possível enviar o código. Tente novamente.' : 'Could not send the code. Try again.'),
    confirm: pt ? 'Não foi possível confirmar o e-mail. Tente novamente.' : 'Could not confirm the email. Try again.',
    'confirm-refresh': pt ? 'Atualize a preferência de e-mail para conferir qual endereço está confirmado.' : 'Refresh your email preference to check which address is verified.',
    code: pt ? 'Código inválido ou expirado. Confira o último código que recebeu ou solicite outro.' : 'Invalid or expired code. Check the last code you received or request another.',
    throttle: pt ? 'Aguarde um pouco antes de pedir outro código.' : 'Wait before requesting another code.',
    rebind: pt ? 'A preferência foi atualizada. Confira o e-mail e confirme o endereço para ativar os resumos.' : 'Your preference was refreshed. Check your email address and confirm it to turn on summaries.',
    'sign-in': pt ? 'Entre na sua conta novamente para continuar.' : 'Sign in again to continue.',
    update: pt ? 'Não foi possível salvar a frequência. Tente novamente.' : 'Could not save the frequency. Try again.',
    clear: pt ? 'Não foi possível remover a preferência. Tente novamente.' : 'Could not remove the preference. Try again.',
  }
  const canConfirm = CODE.test(code.trim())
  const isOn = settings?.cadence && settings.cadence !== 'off'
  const totalsSupported = typeof settings?.includeTotals === 'boolean'
  const expiryLabel = expiresAt && new Intl.DateTimeFormat(pt ? 'pt-BR' : 'en', { hour: 'numeric', minute: '2-digit' }).format(expiresAt)

  function confirm(event) {
    event.preventDefault()
    if (canConfirm) save('confirm', 'POST', ENDPOINT + '/verify/confirm', { code: code.trim() })
  }

  return <section className="card buddy-progress-email" aria-labelledby={heading}>
    <h2 id={heading}>{pt ? 'Resumos por e-mail' : 'Email summaries'}</h2>
    <p className="small muted">{pt
      ? 'Receba um aviso no e-mail da sua conta quando um resumo estiver pronto.'
      : 'Get a message at your account email when a training summary is ready.'}</p>
    {!settings && !problem && !busy && <p className="small" role="status">{pt ? 'Carregando preferência…' : 'Loading preference…'}</p>}
    {settings && !settings.emailMasked && <>
      <p className="small">{pt ? 'Adicione um e-mail à sua conta para receber os resumos.' : 'Add an email to your account to receive summaries.'}</p>
      <Link to="/settings/account" className="acc">{pt ? 'Abrir configurações da conta' : 'Open account settings'}</Link>
    </>}
    {settings?.emailMasked && <>
      <p className="small" role="status"><bdi>{settings.emailMasked}</bdi> · {settings.verified ? statusLabel(settings.cadence)
        : (pt ? 'Confirmação pendente' : 'Confirmation pending')}</p>
      {settings.verified ? <div className="buddy-progress-email-settings">
        <div className="buddy-progress-email-actions">
          <label htmlFor={field}>{pt ? 'Frequência' : 'Frequency'}</label>
          <select id={field} value={selectedCadence} onChange={event => change({ cadence: event.target.value })} disabled={busy}>
            {CHOICES.filter(item => monthlyAllowed || item === 'weekly')
              .map(item => <option key={item} value={item}>{label(item)}</option>)}
          </select>
        </div>
        {totalsSupported && <label className="buddy-progress-email-totals">
          <input type="checkbox" checked={includeTotals} onChange={event => change({ includeTotals: event.target.checked })}
            disabled={busy} aria-labelledby={totalsLabel} aria-describedby={totalsHelp} />
          <span>
            <span id={totalsLabel}>{pt ? 'Incluir totais no e-mail' : 'Include totals in the email'}</span>
            <span id={totalsHelp} className="small muted">{pt
              ? 'Inclui apenas o total de dias ativos e o total de sessões no e-mail. Os detalhes do treino ficam na Central.'
              : 'Adds only the active-day and session counts to the email. Workout details stay in My progress.'}</span>
          </span>
        </label>}
        <div className="buddy-progress-email-actions">
          <Button type="button" size="sm" variant="tinted" disabled={busy}
            onClick={() => save('update', 'PUT', ENDPOINT, { cadence: selectedCadence, timeZone: localTZ(), ...(totalsSupported && { includeTotals }) })}>
            {isOn ? (totalsSupported ? (pt ? 'Salvar preferências' : 'Save preferences') : (pt ? 'Salvar frequência' : 'Save frequency'))
              : (pt ? 'Ativar resumos por e-mail' : 'Turn on email summaries')}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => save('clear', 'DELETE')}>
            {isOn ? (pt ? 'Desativar e-mail' : 'Turn off email') : (pt ? 'Remover confirmação' : 'Remove verification')}
          </Button>
        </div>
      </div> : <>
        {expiryLabel && <p className="small" role="status">{pt
          ? `Código válido até ${expiryLabel}.`
          : `Code valid until ${expiryLabel}.`}</p>}
        <Button ref={requestButton} type="button" size="sm" variant="tinted" disabled={busy}
          onClick={() => save('request', 'POST', ENDPOINT + '/verify/request', {})}>
          {expiresAt ? (pt ? 'Enviar outro código' : 'Send another code') : (pt ? 'Enviar código' : 'Send code')}
        </Button>
        <form className="buddy-progress-email-code" onSubmit={confirm}>
          <label htmlFor={field}>{pt ? 'Código de confirmação' : 'Verification code'}</label>
          <TextField id={field} name="progress-email-code" autoComplete="one-time-code" autoCapitalize="none" spellCheck={false}
            maxLength={32} value={code} onChange={event => change({ code: event.target.value })} disabled={busy} />
          <div className="buddy-progress-email-actions">
            <Button type="submit" size="sm" variant="tinted" disabled={!canConfirm || busy}>
              {pt ? 'Confirmar código' : 'Confirm code'}
            </Button>
            {expiresAt && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => save('clear', 'DELETE')}>
              {pt ? 'Cancelar verificação' : 'Cancel verification'}
            </Button>}
          </div>
        </form>
      </>}
    </>}
    {busy && <p className="small" role="status">{pt ? 'Aguarde…' : 'Please wait…'}</p>}
    {problem && <p className="small" role="alert">{errors[problem]}</p>}
    {problem === 'load' && <Button type="button" size="sm" variant="tinted" onClick={() => reload(value => value + 1)}>
      {pt ? 'Tentar novamente' : 'Retry'}
    </Button>}
    {problem === 'confirm-refresh' && <Button type="button" size="sm" variant="tinted" onClick={() => reload(value => value + 1)}>
      {pt ? 'Atualizar preferência' : 'Refresh preference'}
    </Button>}
  </section>
}
