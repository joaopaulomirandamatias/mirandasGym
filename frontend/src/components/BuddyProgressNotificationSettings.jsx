import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { localTZ } from '../lib/format.js'
import { deviceId, enablePush, pushSupported } from '../lib/push.js'
import { usePushSetup } from '../lib/use-push-setup.js'
import { useStore } from '../store/useStore.js'
import { Button } from './ui.jsx'
import './BuddyProgressNotificationSettings.css'

const ENDPOINT = '/api/buddy/progress/notifications'
const CADENCES = {
  off: ['Desativados', 'Off'],
  weekly: ['Semanais', 'Weekly'],
  monthly: ['Mensais', 'Monthly'],
  both: ['Semanais e mensais', 'Weekly and monthly'],
}
const CHOICES = ['weekly', 'monthly', 'both']

function readSettings(value) {
  if (typeof value?.cadence !== 'string' || !Object.hasOwn(CADENCES, value.cadence) ||
      (value.cadence === 'off'
        ? value.deviceId !== null || value.timeZone !== null
        : !(typeof value.deviceId === 'string' && value.deviceId && typeof value.timeZone === 'string' && value.timeZone))) {
    throw new Error('Invalid progress notification settings')
  }
  return value
}

export default function BuddyProgressNotificationSettings({ userId, pt, monthlyAllowed = true }) {
  const heading = useId()
  const frequency = useId()
  const server = useStore(state => state.sync?.server)
  const [retry, setRetry] = useState(0)
  const [settings, setSettings] = useState(null)
  const [selected, setSelected] = useState('weekly')
  const [browserId, setBrowserId] = useState(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const activeWrite = useRef(null)
  const session = useRef(null)
  const supported = pushSupported()
  const { setup, failed: setupFailed, retry: retrySetup } = usePushSetup(supported && Boolean(userId))
  const label = cadence => CADENCES[cadence][pt ? 0 : 1]
  const statusLabel = cadence => {
    if (!monthlyAllowed && cadence === 'monthly') return pt ? 'Mensal pausado no plano Grátis' : 'Monthly delivery paused on the Free plan'
    if (!monthlyAllowed && cadence === 'both') return pt
      ? 'Semanal ativo · Mensal pausado no plano Grátis'
      : 'Weekly delivery on · Monthly delivery paused on the Free plan'
    return label(cadence)
  }
  const selectedCadence = monthlyAllowed ? selected : 'weekly'

  useEffect(() => {
    let active = Boolean(userId)
    const ownsSession = state => state.user?.id === userId && state.sync?.server === server
    const isCurrent = () => active && ownsSession(useStore.getState())
    const unsubscribe = useStore.subscribe(state => { if (!ownsSession(state)) active = false })
    session.current = isCurrent
    setSettings(null)
    setBusy(false)
    setProblem('')
    if (isCurrent()) api(ENDPOINT).then(readSettings).then(preference => {
      if (!isCurrent()) return
      setSettings(preference)
      setSelected(preference.cadence === 'off' ? 'weekly' : preference.cadence)
      setBrowserId(supported && preference.cadence !== 'off' ? deviceId() : null)
    }).catch(() => { if (isCurrent()) setProblem('load') })
    return () => { active = false; unsubscribe() }
  }, [userId, server, retry, supported])

  async function save(cadence) {
    const isCurrent = session.current
    if (!settings || !isCurrent?.() || activeWrite.current === isCurrent || (cadence !== 'off' && !setup)) return
    activeWrite.current = isCurrent
    setBusy(true)
    setProblem('')
    let verifying = cadence !== 'off'
    let browser
    try {
      if (verifying) {
        browser = deviceId()
        if (!supported || !browser) throw new Error('No browser destination')
        await enablePush(setup, isCurrent)
        if (!isCurrent()) return
        if (browser !== deviceId()) throw new Error('The browser destination changed')
        verifying = false
      }
      const body = browser ? { cadence, deviceId: browser, timeZone: localTZ() } : { cadence }
      if (!isCurrent()) return
      const preference = readSettings(await api(ENDPOINT, { method: 'PUT', body: JSON.stringify(body) }))
      if (!isCurrent()) return
      setSettings(preference)
      if (preference.cadence !== 'off') setSelected(preference.cadence)
      if (browser) setBrowserId(browser)
    } catch (error) {
      if (isCurrent()) setProblem(verifying || error?.data?.code === 'buddy-progress-subscription-required' ? 'browser' : 'save')
    } finally {
      if (activeWrite.current === isCurrent) activeWrite.current = null
      if (isCurrent()) setBusy(false)
    }
  }

  const isOn = settings && settings.cadence !== 'off'
  const here = isOn && settings.deviceId === browserId
  const errors = {
    load: pt ? 'Não foi possível carregar a preferência.' : 'Could not load your preference.',
    browser: pt ? 'Permita as notificações deste navegador e tente novamente.' : 'Allow browser notifications and try again.',
    save: pt ? 'Não foi possível salvar a preferência. Tente novamente.' : 'Could not save your preference. Try again.',
  }
  return <section className="card buddy-progress-notifications" aria-labelledby={heading}>
    <h2 id={heading}>{pt ? 'Avisos de resumo' : 'Summary notifications'}</h2>
    <p className="small muted">{pt
      ? 'Escolha um navegador para receber os avisos. Os detalhes do treino ficam na Central.'
      : 'Choose one browser for the alerts. Open My progress to see your workout details.'}</p>
    {settings ? <>
      <p role="status" className="small">{statusLabel(settings.cadence)}
        {isOn && (here
          ? (pt ? ' · Neste navegador' : ' · This browser')
          : (pt ? ' · Em outro navegador' : ' · Another browser'))}</p>
      <div className="buddy-progress-notification-actions">
        {supported && <>
          <label htmlFor={frequency}>{pt ? 'Frequência' : 'Frequency'}</label>
          <select id={frequency} value={selectedCadence} onChange={event => setSelected(event.target.value)} disabled={busy}>
            {CHOICES.filter(cadence => monthlyAllowed || cadence === 'weekly')
              .map(cadence => <option key={cadence} value={cadence}>{label(cadence)}</option>)}
          </select>
          <Button type="button" size="sm" variant="tinted" disabled={busy || !setup} onClick={() => save(selectedCadence)}>
            {here ? (pt ? 'Salvar frequência' : 'Save frequency') : (pt ? 'Receber neste navegador' : 'Receive in this browser')}
          </Button>
        </>}
        {isOn && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => save('off')}>
          {pt ? 'Desativar' : 'Turn off'}
        </Button>}
      </div>
      {supported && setupFailed && <>
        <p role="alert" className="small">{pt ? 'Não foi possível preparar as notificações.' : 'Could not set up notifications.'}</p>
        <Button type="button" size="sm" variant="ghost" onClick={retrySetup}>{pt ? 'Tentar novamente' : 'Retry'}</Button>
      </>}
      {!supported && <p className="small muted">{pt
        ? 'Escolha um navegador com suporte a notificações para ativar os avisos.'
        : 'Use a browser that supports notifications to turn on alerts.'}</p>}
    </> : problem !== 'load' && <p role="status" className="small">{pt ? 'Carregando preferência…' : 'Loading preference…'}</p>}
    {busy && <p role="status" className="small">{pt ? 'Salvando preferência…' : 'Saving preference…'}</p>}
    {problem && <p role="alert" className="small">{errors[problem]}</p>}
    {problem === 'load' && <Button type="button" size="sm" variant="tinted" onClick={() => setRetry(count => count + 1)}>
      {pt ? 'Tentar novamente' : 'Retry'}
    </Button>}
  </section>
}
