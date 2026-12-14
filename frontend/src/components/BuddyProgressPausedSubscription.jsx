import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { useStore } from '../store/useStore.js'
import { Button } from './ui.jsx'

const CHANNELS = {
  email: { available: 'buddyProgressEmail', revocable: 'buddyProgressEmailCanRevoke', pt: 'e-mail', en: 'email' },
  whatsapp: { available: 'buddyProgressWhatsApp', revocable: 'buddyProgressWhatsAppCanRevoke', pt: 'WhatsApp', en: 'WhatsApp' },
}

export function buddyProgressContactOwner(state) {
  const { user, config, ready, sync, tourSandbox } = state
  return ready && !tourSandbox && config?.signed_in === true && sync?.server &&
    !sync.held && !sync.auth && sync.status !== 'held' && sync.status !== 'auth' ? user?.id : null
}

function PausedSubscription({ channel, pt, userId, server }) {
  const heading = useId()
  const { available, revocable, pt: label, en } = CHANNELS[channel]
  const canRemove = useStore(state => state.config?.[revocable] === true)
  const [status, setStatus] = useState('idle')
  const pending = useRef(null)
  const inScope = state => buddyProgressContactOwner(state) === userId && state.sync.server === server &&
    state.config[available] !== true

  useEffect(() => {
    const unsubscribe = useStore.subscribe(state => {
      if (inScope(state)) return
      pending.current = null
      setStatus('idle')
    })
    return () => { pending.current = null; unsubscribe() }
  }, [userId, server, available])

  async function remove() {
    const store = useStore.getState()
    if (!inScope(store) || store.config[revocable] !== true || pending.current) return
    const operation = {}
    pending.current = operation
    const current = () => pending.current === operation && inScope(useStore.getState())
    setStatus('working')
    try {
      const result = await api('/api/buddy/progress/' + channel + '/subscription', { method: 'DELETE' })
      if (result?.ok !== true) throw new Error('Subscription removal could not be confirmed')
      if (!current()) return
      setStatus('removed')
      let config
      try {
        config = await store.refreshConfig?.()
        // An existing request could have read the subscription before the deletion committed.
        if (current() && config?.[revocable] === true) config = await store.refreshConfig()
      } catch { /* The deletion was already confirmed. */ }
      if (!config && current()) {
        useStore.setState(state => state.config === store.config
          ? { config: { ...state.config, [revocable]: false } } : state)
      }
    } catch (error) {
      if (current()) setStatus(error?.status === 401 ? 'sign-in' : 'error')
    } finally {
      if (pending.current === operation) pending.current = null
    }
  }

  if (!canRemove && status !== 'removed') return null
  return <section className="card" aria-labelledby={heading}>
    <h2 id={heading}>{pt ? `Resumos por ${label}` : `Summaries via ${en}`}</h2>
    {status === 'removed' ? <p role="status">{pt
      ? `Vínculo de resumos por ${label} removido.` : `Your ${en} summary subscription was removed.`}</p> : <>
      <p className="small muted">{pt
        ? 'O envio está pausado. Remova o vínculo se preferir que os resumos não voltem quando o envio for retomado.'
        : 'Delivery is paused. Remove the subscription to stop summaries from resuming when delivery is available again.'}</p>
      {status !== 'sign-in' && <Button type="button" variant="tinted" size="sm" disabled={status === 'working'}
        aria-busy={status === 'working'} onClick={remove}>
        {status === 'working' ? (pt ? 'Removendo vínculo…' : 'Removing subscription…')
          : (pt ? 'Cancelar recebimento' : 'Cancel summaries')}
      </Button>}
      {status === 'error' && <p role="alert">{pt
        ? 'Não foi possível cancelar o recebimento. Tente novamente.'
        : 'Could not cancel summaries. Try again.'}</p>}
      {status === 'sign-in' && <p role="alert">{pt
        ? 'Entre na sua conta novamente para continuar.' : 'Sign in again to continue.'}</p>}
    </>}
  </section>
}

export default function BuddyProgressPausedSubscription({ channel, pt }) {
  const userId = useStore(buddyProgressContactOwner)
  const server = useStore(state => state.sync?.server)
  const available = useStore(state => state.config?.[CHANNELS[channel].available] === true)
  if (!userId || available) return null
  return <PausedSubscription key={JSON.stringify([channel, userId, server])}
    channel={channel} pt={pt} userId={userId} server={server} />
}
