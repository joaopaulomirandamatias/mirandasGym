import { useEffect, useRef, useState } from 'react'
import { Button } from '../components/ui.jsx'
import { api } from '../lib/api.js'
import './challenge-checkin-actions.css'

const reactions = ['like', 'cheer', 'together']
const unavailableStatuses = [401, 403, 404]

export function canEncourage(challengeId, checkinId, myReaction) {
  return !!challengeId && !!checkinId && (myReaction === null || reactions.includes(myReaction))
}

function CheckinActions({ challengeId, checkinId, myReaction, reactionUpdate, name, onComments, onReaction, disabled }) {
  const [savedReaction, setSavedReaction] = useState(myReaction)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [confirmation, setConfirmation] = useState(null)
  const [unavailable, setUnavailable] = useState(false)
  const request = useRef(null)
  const reaction = reactionUpdate === undefined ? savedReaction : reactionUpdate.myReaction
  useEffect(() => () => request.current?.abort(), [])

  async function encourage() {
    if (request.current || reaction || unavailable || disabled) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setProblem('')
    try {
      const { social } = await api('/api/challenges/reaction', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify({ id: challengeId, checkinId, reaction: 'cheer', onlyIfAbsent: true })
      })
      if (controller.signal.aborted) return
      if (!reactions.includes(social?.myReaction)) throw new Error('Missing reaction')
      setSavedReaction(social.myReaction)
      setConfirmation(social.myReaction)
      onReaction?.(checkinId, social)
    } catch (error) {
      if (controller.signal.aborted) return
      if (unavailableStatuses.includes(error?.status)) {
        setUnavailable(true)
        setProblem(error.status === 401 ? 'Entre na conta para reagir ao check-in.' : 'Este check-in não está mais disponível.')
      } else {
        setProblem('Não foi possível registrar o incentivo. Tente novamente.')
      }
    } finally {
      if (request.current === controller) request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <div className="challenge-checkin-actions">
    {!unavailable && <div className="challenge-checkin-buttons">
      {reaction ? <span className="small muted">Você já reagiu</span>
        : <Button type="button" variant="tinted" icon="heart" aria-label={busy ? 'Registrando incentivo' : `Boa! para ${name}`}
            aria-busy={busy} disabled={busy || disabled} onClick={encourage}>{busy ? 'Enviando…' : 'Boa!'}</Button>}
      <Button type="button" variant="ghost" icon="chat" aria-label={`Ver comentários do check-in de ${name}`}
        disabled={disabled} onClick={onComments}>Ver comentários</Button>
    </div>}
    {confirmation && reaction === confirmation && <p className="small muted" role="status">
      {confirmation === 'cheer' ? 'Incentivo registrado.' : 'Sua reação anterior foi mantida.'}
    </p>}
    {problem && <p className="intg-problem" role="alert">{problem}</p>}
  </div>
}

export default function ChallengeCheckinActions(props) {
  const { challengeId, checkinId, myReaction } = props
  if (!canEncourage(challengeId, checkinId, myReaction)) return null
  return <CheckinActions key={`${challengeId}:${checkinId}:${myReaction || ''}`} {...props} />
}
