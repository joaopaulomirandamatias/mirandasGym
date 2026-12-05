import { useRef, useState } from 'react'
import { api, remoteAuth } from '../lib/api.js'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { Button } from './ui.jsx'
import './community-rules.css'

const endpoint = '/api/community-rules'

function validRules(rules) {
  return Number.isSafeInteger(rules?.v) && /^[a-f0-9]{64}$/.test(rules?.hash) && typeof rules?.text === 'string' && !!rules.text.trim()
}

function publicationScope() {
  const account = useStore.getState().user?.id
  const remote = remoteAuth()
  const page = window.location.hash
  return () => {
    const current = remoteAuth()
    if (!account || useStore.getState().user?.id !== account || current?.base !== remote?.base ||
        current?.headers?.Authorization !== remote?.headers?.Authorization || window.location.hash !== page) {
      throw new Error('A tela ou a conta mudou. Abra a publicação novamente.')
    }
  }
}

async function readStatus(stillHere) {
  stillHere()
  const status = await api(endpoint, { cache: 'no-store' })
  stillHere()
  if (typeof status?.accepted !== 'boolean' || !validRules(status.rules)) {
    throw new Error('Não foi possível conferir as regras de publicação. Tente novamente.')
  }
  return status
}

function askRules(status, stillHere) {
  return new Promise(resolve => {
    let unsubscribe = () => {}
    const sheet = useUI.getState().openSheet(() => <RulesSheet initial={status} stillHere={stillHere} finish={answer => {
      unsubscribe()
      resolve(answer)
      sheet.close()
    }} />)
    unsubscribe = useUI.subscribe(({ sheets }) => {
      if (sheets.some(item => item.id === sheet.id)) return
      unsubscribe()
      resolve(false)
    })
  })
}

function RulesSheet({ initial, stillHere, finish }) {
  const [rules, setRules] = useState(initial.rules)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const saving = useRef(false)
  async function accept() {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setError('')
    try {
      stillHere()
      const saved = await api(endpoint, { method: 'POST', body: JSON.stringify({ accepted: true, v: rules.v, hash: rules.hash }) })
      stillHere()
      if (saved?.accepted !== true || saved.rules?.v !== rules.v || saved.rules?.hash !== rules.hash) {
        throw new Error('Não foi possível confirmar o aceite. Tente novamente.')
      }
      finish(true)
    } catch (cause) {
      if (cause?.data?.code === 'community-rules-changed' && validRules(cause.data.rules)) {
        setRules(cause.data.rules)
        setError('As regras foram atualizadas. Leia a nova versão antes de aceitar.')
      } else setError(cause?.message || 'Não foi possível salvar o aceite. Tente novamente.')
    } finally {
      saving.current = false
      setBusy(false)
    }
  }
  return <section className="community-rules">
    <h3>Regras da comunidade</h3>
    <p className="small dim">Versão {rules.v}</p>
    <p className="community-rules-text">{rules.text}</p>
    {error && <p className="intg-problem" role="alert">{error}</p>}
    <div className="row community-rules-actions">
      {!initial.accepted && <Button type="button" variant="primary" disabled={busy} onClick={accept}>
        {busy ? 'Salvando…' : 'Aceitar regras'}
      </Button>}
      <Button type="button" variant="ghost" disabled={busy} onClick={() => finish(false)}>{initial.accepted ? 'Fechar' : 'Agora não'}</Button>
    </div>
  </section>
}

export async function publishWithRules(publish) {
  const stillHere = publicationScope()
  const status = await readStatus(stillHere)
  if (!status.accepted && !await askRules(status, stillHere)) throw new Error('Aceite as regras da comunidade para publicar.')
  stillHere()
  try { return await publish(stillHere) }
  catch (error) {
    // The server can replace its rules between the lookup and the submission. This error is
    // returned before a publication is created, so the same draft can be submitted once more.
    if (error?.data?.code !== 'community-rules-required') throw error
    const latest = await readStatus(stillHere)
    if (!latest.accepted && !await askRules(latest, stillHere)) throw new Error('Aceite as regras da comunidade para publicar.')
    stillHere()
    return publish(stillHere)
  }
}

export function CommunityRulesButton() {
  const [busy, setBusy] = useState(false)
  async function open() {
    if (busy) return
    setBusy(true)
    try {
      const stillHere = publicationScope()
      await askRules(await readStatus(stillHere), stillHere)
    } catch (error) { useUI.getState().toast(error?.message || 'Não foi possível abrir as regras.') }
    finally { setBusy(false) }
  }
  return <Button type="button" variant="ghost" disabled={busy} onClick={open}>Regras da comunidade</Button>
}
