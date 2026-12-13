import { useEffect, useState } from 'react'
import { preparePush } from './push.js'

export function usePushSetup(enabled) {
  const [setup, setSetup] = useState(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!enabled) return
    let current = true
    preparePush().then(value => {
      if (current) setSetup(value)
    }).catch(() => {
      if (current) setFailed(true)
    })
    return () => { current = false }
  }, [enabled, attempt])

  return {
    setup,
    failed,
    retry() {
      setSetup(null)
      setFailed(false)
      setAttempt(previous => previous + 1)
    },
  }
}
