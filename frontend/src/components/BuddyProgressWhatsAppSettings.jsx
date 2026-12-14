import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { localTZ } from '../lib/format.js'
import { useStore } from '../store/useStore.js'
import { Button, TextField } from './ui.jsx'
import './BuddyProgressWhatsAppSettings.css'

const ENDPOINT = '/api/buddy/progress/whatsapp'
const CADENCES = {
  off: ['Envio desativado', 'Delivery off'],
  weekly: ['Semanal', 'Weekly'],
  monthly: ['Mensal', 'Monthly'],
  both: ['Semanal e mensal', 'Weekly and monthly'],
}
const CHOICES = ['weekly', 'monthly', 'both']
const PHONE = /^\+[1-9]\d{6,14}$/
const MASKED_PHONE = /^•••• \d{4}$/u
const MESSAGE = /^BUDBOOST [A-Za-z0-9_-]{22}$/
const EMPTY = { settings: null, cadence: 'weekly', phone: '', challenge: null, busy: false, problem: '', checked: false }

function readSettings(data) {
  const { cadence, timeZone, verified, phoneMasked, verificationPending, reverificationRequired = false } = data ?? {}
  if (typeof cadence !== 'string' || !Object.hasOwn(CADENCES, cadence) || typeof verified !== 'boolean' || typeof verificationPending !== 'boolean' ||
      typeof reverificationRequired !== 'boolean' || (reverificationRequired && (verified || verificationPending)) ||
      (verified ? typeof phoneMasked !== 'string' || !MASKED_PHONE.test(phoneMasked) || verificationPending : phoneMasked !== null) ||
      (cadence === 'off' ? timeZone !== null : !verified || typeof timeZone !== 'string' || !timeZone)) {
    throw new Error('Invalid WhatsApp summary settings')
  }
  return { cadence, timeZone, verified, phoneMasked, verificationPending, reverificationRequired }
}

function readChallenge(value) {
  if (typeof value?.url !== 'string' || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0 || value.expiresAt > 8.64e15) {
    throw new Error('Invalid WhatsApp verification link')
  }
  const url = new URL(value.url)
  const query = [...url.searchParams]
  if (url.origin !== 'https://wa.me' || url.username || url.password || url.hash || !/^\/[1-9]\d{6,14}$/.test(url.pathname) ||
      query.length !== 1 || query[0][0] !== 'text' || !MESSAGE.test(query[0][1])) {
    throw new Error('Invalid WhatsApp verification link')
  }
  return { url: url.href, expiresAt: value.expiresAt }
}

const RECHECK = new Set(['buddy-progress-whatsapp-already-verified', 'buddy-progress-whatsapp-verification-required'])
const whatsappUnavailable = error => error?.status === 404 && error.data?.code === 'buddy-progress-whatsapp-unavailable'

export default function BuddyProgressWhatsAppSettings({ userId, pt, monthlyAllowed = true, onUnavailable }) {
  const heading = useId()
  const field = useId()
  const help = useId()
  const server = useStore(state => state.sync?.server)
  const account = useStore(state => state.user?.id)
  const [revision, reload] = useState(0)
  const [view, setView] = useState(EMPTY)
  const session = useRef(null)
  const pending = useRef(null)
  const isOwner = Boolean(userId) && view.userId === userId && account === userId && view.server === server
  const { settings, cadence, phone, challenge, busy, problem, checked } = isOwner ? view : EMPTY
  const label = key => CADENCES[key][pt ? 0 : 1]
  const text = (portuguese, english) => pt ? portuguese : english
  const statusLabel = cadence => {
    if (!monthlyAllowed && cadence === 'monthly') return text('Mensal pausado no plano Grátis', 'Monthly delivery paused on the Free plan')
    if (!monthlyAllowed && cadence === 'both') return text('Semanal ativo · Mensal pausado no plano Grátis',
      'Weekly delivery on · Monthly delivery paused on the Free plan')
    return label(cadence)
  }
  const selectedCadence = monthlyAllowed ? cadence : 'weekly'
  const change = patch => setView(previous => ({ ...previous, ...patch }))

  useEffect(() => {
    const owns = state => Boolean(userId) && state.user?.id === userId && state.sync?.server === server
    let active = owns(useStore.getState())
    let reloading = false
    const isCurrent = () => active && owns(useStore.getState())
    const unsubscribe = useStore.subscribe(state => {
      if (!owns(state)) {
        if (active) setView(EMPTY)
        active = false
      } else if (!active && !reloading) {
        reloading = true
        reload(current => current + 1)
      }
    })
    session.current = isCurrent
    setView({ ...EMPTY, userId, server })
    if (isCurrent()) api(ENDPOINT).then(readSettings).then(result => {
      if (isCurrent()) change({ settings: result, cadence: result.cadence === 'off' ? 'weekly' : result.cadence })
    }).catch(error => {
      if (!isCurrent()) return
      change({ problem: 'load' })
      if (whatsappUnavailable(error)) onUnavailable?.()
    })
    return () => { active = false; unsubscribe() }
  }, [userId, server, revision, onUnavailable])

  useEffect(() => {
    if (!challenge) return
    const expire = () => setView(current => current.challenge === challenge
      ? { ...current, challenge: null, checked: false, problem: 'expired' } : current)
    const delay = challenge.expiresAt - Date.now()
    if (delay <= 0) { expire(); return }
    const timer = setTimeout(expire, Math.min(delay, 2147483647))
    return () => clearTimeout(timer)
  }, [challenge])

  async function operate(action, options, path = ENDPOINT) {
    const isCurrent = session.current
    if (!settings || !isCurrent?.() || pending.current === isCurrent) return
    pending.current = isCurrent
    change({ busy: true, checked: false, problem: '', ...(action === 'request' && { challenge: null }) })
    try {
      const data = options ? await api(path, options) : await api(path)
      if (!isCurrent()) return
      if (action === 'request') change({ phone: '' })
      const result = readSettings(data)
      let newChallenge = null
      let problem = ''
      if (action === 'request') {
        try { newChallenge = readChallenge(data.challenge) }
        catch { problem = 'request' }
      }
      setView(current => ({
        ...current,
        settings: result,
        cadence: result.cadence === 'off' ? (action === 'clear' ? 'weekly' : current.cadence) : result.cadence,
        phone: action === 'request' || action === 'clear' || result.verified ? '' : current.phone,
        challenge: result.verificationPending && !result.verified ? newChallenge || current.challenge : null,
        checked: action === 'check' && !result.verified,
        problem,
      }))
    } catch (error) {
      if (!isCurrent()) return
      if (whatsappUnavailable(error)) onUnavailable?.()
      if (RECHECK.has(error?.data?.code)) {
        change({ phone: '', challenge: null })
        try {
          const current = readSettings(await api(ENDPOINT))
          if (isCurrent()) change({ settings: current, cadence: current.cadence === 'off' ? 'weekly' : current.cadence, problem: 'recheck' })
        } catch (readError) {
          if (isCurrent()) {
            change({ settings: null, problem: 'load' })
            if (whatsappUnavailable(readError)) onUnavailable?.()
          }
        }
      } else if (error?.status === 401) {
        change({ settings: null, phone: '', challenge: null, problem: 'sign-in' })
      } else {
        change({ problem: error?.status === 429 ? 'throttle' : (error?.status === 404 || error?.status === 503) ? 'unavailable' : action })
      }
    } finally {
      if (pending.current === isCurrent) pending.current = null
      if (isCurrent()) change({ busy: false })
    }
  }

  const e164 = phone.trim().replace(/[ ().-]/g, '')
  const validPhone = PHONE.test(e164)
  const request = event => {
    event.preventDefault()
    if (validPhone) operate('request', { method: 'POST', body: JSON.stringify({ phone: e164 }) }, ENDPOINT + '/verify/request')
  }
  const enabled = settings && settings.cadence !== 'off'
  const link = challenge && challenge.expiresAt > Date.now() ? challenge.url : null
  const expiry = link && new Intl.DateTimeFormat(pt ? 'pt-BR' : 'en', { hour: 'numeric', minute: '2-digit' }).format(challenge.expiresAt)
  const errors = {
    load: text('Não foi possível carregar a preferência de WhatsApp.', 'Could not load your WhatsApp preference.'),
    request: text('Não foi possível gerar o link. Confira o número e tente novamente.', 'Could not create the link. Check your number and try again.'),
    check: text('Não foi possível atualizar a confirmação. Tente novamente.', 'Could not check the verification. Try again.'),
    save: text('Não foi possível salvar a frequência. Tente novamente.', 'Could not save your frequency. Try again.'),
    clear: text('Não foi possível desvincular o WhatsApp. Tente novamente.', 'Could not unlink WhatsApp. Try again.'),
    expired: text('O link expirou. Gere outro para confirmar seu número.', 'The link expired. Create a new one to verify your number.'),
    throttle: text('Aguarde um pouco antes de tentar novamente.', 'Wait a little before trying again.'),
    unavailable: text('A configuração de WhatsApp está indisponível no momento.', 'WhatsApp settings are temporarily unavailable.'),
    recheck: text('A configuração mudou. Confira o estado atual antes de continuar.', 'Your preference changed. Review its current status to continue.'),
    'sign-in': text('Entre na sua conta novamente para continuar.', 'Sign in again to continue.'),
  }

  return <section className="card buddy-progress-whatsapp" aria-labelledby={heading}>
    <h2 id={heading}>{text('Avisos por WhatsApp', 'WhatsApp alerts')}</h2>
    <p className="small muted">{text('Receba um aviso quando seu resumo estiver pronto. Os detalhes do treino ficam na Central.',
      'Get a message when your summary is ready. Workout details stay in My progress.')}</p>
    {!settings && !problem && <p className="small" role="status">{text('Carregando preferência…', 'Loading preference…')}</p>}
    {settings?.verified && <>
      <p className="small" role="status"><bdi>{settings.phoneMasked}</bdi> · {statusLabel(settings.cadence)}</p>
      <div className="buddy-progress-whatsapp-actions">
        <label htmlFor={field}>{text('Frequência', 'Frequency')}</label>
        <select id={field} value={selectedCadence} onChange={event => change({ cadence: event.target.value })} disabled={busy}>
          {CHOICES.filter(item => monthlyAllowed || item === 'weekly')
            .map(item => <option key={item} value={item}>{label(item)}</option>)}
        </select>
        <Button type="button" size="sm" variant="tinted" disabled={busy}
          onClick={() => operate('save', { method: 'PUT', body: JSON.stringify({ cadence: selectedCadence, timeZone: localTZ() }) })}>
          {enabled ? text('Salvar frequência', 'Save frequency') : text('Ativar avisos no WhatsApp', 'Turn on WhatsApp alerts')}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => operate('clear', { method: 'DELETE' })}>
          {enabled ? text('Desativar e desvincular', 'Turn off and unlink') : text('Desvincular número', 'Unlink number')}
        </Button>
      </div>
      {enabled && <p className="small muted">{text('Você também pode cancelar enviando SAIR na conversa do WhatsApp.', 'You can also unsubscribe by sending SAIR in the WhatsApp chat.')}</p>}
    </>}
    {settings && !settings.verified && <>
      {settings.reverificationRequired && <>
        <p className="small" role="status">{text('Confirme seu número na conversa atual do BudBoost e ative os avisos novamente.',
          'Confirm your number in the current BudBoost chat and turn alerts back on.')}</p>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => operate('clear', { method: 'DELETE' })}>
          {text('Remover vínculo anterior', 'Remove previous link')}
        </Button>
      </>}
      {settings.verificationPending && <>
        <p className="small" role="status">{text('Aguardando confirmação do número.', 'Waiting for phone number verification.')}</p>
        {link && <p className="small muted">{text(`Envie a mensagem pronta pelo WhatsApp até ${expiry}. Depois volte e atualize a confirmação.`,
          `Send the prefilled message in WhatsApp by ${expiry}. Then return here and check your verification.`)}</p>}
        {checked && <p className="small" role="status">{text('A confirmação ainda não chegou. Confira se você enviou a mensagem pelo número informado.',
          'Verification has not arrived. Check that you sent the message from the number you entered.')}</p>}
        <div className="buddy-progress-whatsapp-actions">
          {link && !busy && <a className="btn tinted sm" href={link} target="_blank" rel="noopener noreferrer"
            onClick={event => { if (!session.current?.() || challenge.expiresAt <= Date.now()) event.preventDefault() }}>
            {text('Abrir WhatsApp', 'Open WhatsApp')}
          </a>}
          <Button type="button" size="sm" variant="tinted" disabled={busy} onClick={() => operate('check')}>
            {text('Atualizar confirmação', 'Check verification')}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => operate('clear', { method: 'DELETE' })}>
            {text('Cancelar verificação', 'Cancel verification')}
          </Button>
        </div>
      </>}
      {checked && !settings.verificationPending && <p className="small" role="status">
        {text('Não há confirmação pendente. Gere outro link para continuar.', 'No verification is pending. Create another link to continue.')}
      </p>}
      {!link && <form className="buddy-progress-whatsapp-form" onSubmit={request}>
        <label htmlFor={field}>{text('Seu número de WhatsApp', 'Your WhatsApp number')}</label>
        <p id={help} className="small muted">{text('Inclua o DDI, como +55 no Brasil, seguido do DDD e do número.', 'Include your country code, area code and number.')}</p>
        <TextField id={field} aria-describedby={help} type="tel" inputMode="tel" autoComplete="off"
          maxLength={32} value={phone} onChange={event => change({ phone: event.target.value })} disabled={busy} />
        <Button type="submit" size="sm" variant="tinted" disabled={busy || !validPhone}>
          {settings.verificationPending ? text('Gerar novo link', 'Create a new link') : text('Gerar link de verificação', 'Create verification link')}
        </Button>
      </form>}
    </>}
    {busy && <p className="small" role="status">{text('Aguarde…', 'Please wait…')}</p>}
    {problem && <p className="small" role="alert">{errors[problem]}</p>}
    {problem === 'load' && <Button type="button" size="sm" variant="tinted" onClick={() => reload(current => current + 1)}>
      {text('Tentar novamente', 'Retry')}
    </Button>}
  </section>
}
