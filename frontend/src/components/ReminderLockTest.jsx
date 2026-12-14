import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { currentPushTestDevice } from '../lib/push.js'
import { useStore } from '../store/useStore.js'
import { Button } from './ui.jsx'

const ENDPOINT = '/api/push/test-device/locked'
const POLL_MS = 4000
const MAX_REQUEST_MS = 5500
const STATES = ['scheduled', 'sending', 'accepted', 'not-accepted', 'cancelled']
const pending = test => test?.state === 'scheduled' || test?.state === 'sending'
const visible = () => document.visibilityState !== 'hidden'
const testUrl = id => `${ENDPOINT}?id=${encodeURIComponent(id)}`
const deviceTestUrl = id => `${ENDPOINT}?deviceId=${encodeURIComponent(id)}`
const testReadOptions = { timeout: MAX_REQUEST_MS, cache: 'no-store' }
const touchTarget = { minHeight: 44, maxWidth: '100%' }

function readTest(response, expectedId) {
  if (typeof response?.id !== 'string' || !response.id || (expectedId && response.id !== expectedId) ||
      !STATES.includes(response.state) || !Number.isSafeInteger(response.scheduledAt) || response.scheduledAt <= 0) {
    throw new Error('Invalid reminder test response')
  }
  return { id: response.id, state: response.state, scheduledAt: response.scheduledAt }
}

function problemOf(error, native = false) {
  const code = error?.data?.code || error?.code
  if (error?.status === 404) return 'Este teste expirou. Agende outro para conferir.'
  if (error?.status === 429) return 'Foram feitos muitos testes. Aguarde antes de tentar de novo.'
  if (code === 'push-lock-test-busy') return 'O serviço está ocupado com outro teste. Aguarde alguns instantes e tente de novo.'
  if (error?.status === 409 || code === 'push-test-subscription') return 'A inscrição mudou. Reative as notificações deste navegador e tente de novo.'
  if (code === 'lock-test-permission') return 'Permita notificações do BudBoost nos ajustes do aparelho e tente de novo.'
  if (code === 'lock-test-unavailable') return 'O teste de notificações locais não está disponível neste aparelho.'
  return native ? 'Não foi possível atualizar o teste neste aparelho. Tente de novo.'
    : 'Não foi possível atualizar o teste neste navegador. Tente de novo.'
}

const STATUS = {
  scheduled: 'Teste agendado. Bloqueie a tela agora e confira se o aviso aparece.',
  sending: 'O serviço está tentando enviar o teste. Confira neste navegador.',
  accepted: 'O serviço de notificações aceitou o teste. Confira se o aviso apareceu neste navegador.',
  'not-accepted': 'O serviço de notificações não aceitou o teste.',
  cancelled: 'Teste cancelado.',
}

function LockTest({ native, userId, server, disabled }) {
  const descriptionId = useId()
  const [subscribed, setSubscribed] = useState(native)
  const [test, setTest] = useState(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const scope = useRef(null)
  const action = useRef(null)
  const revision = useRef(0)
  const lastRead = useRef(-Infinity)
  const knownTest = useRef(null)
  const updateTest = useCallback(next => {
    knownTest.current = next
    setTest(next)
  }, [])

  useEffect(() => {
    let active = true
    let check = 0
    let deviceId
    let lastLookupAt = -Infinity
    const owns = store => store.user?.id === userId && store.sync?.server === server &&
      !store.tourSandbox && (native || store.config?.pushLockScreenTest === true)
    const current = () => active && owns(useStore.getState())
    const unsubscribe = useStore.subscribe(store => { if (!owns(store)) active = false })
    scope.current = current
    const refreshDevice = async () => {
      if (native || !visible() || !current()) return
      const seq = ++check
      const device = await currentPushTestDevice().catch(() => null)
      if (!current() || seq !== check) return
      setSubscribed(!!device)
      if (deviceId !== device?.deviceId) lastLookupAt = -Infinity
      deviceId = device?.deviceId
      if (!deviceId || !visible() || knownTest.current || action.current || Date.now() - lastLookupAt < 1000) return

      lastLookupAt = Date.now()
      const lookup = { deviceId }
      action.current = lookup
      const accepts = () => current() && deviceId === lookup.deviceId && !knownTest.current
      setBusy(true)
      try {
        const response = await api(deviceTestUrl(lookup.deviceId), testReadOptions)
        if (accepts()) {
          const next = response?.test === null ? null : readTest(response?.test)
          if (next) lastRead.current = Date.now()
          updateTest(next)
          setProblem('')
        }
      } catch (error) {
        if (accepts()) setProblem(error?.status === 404 ? '' : problemOf(error))
      } finally {
        if (action.current === lookup) action.current = null
        if (current()) setBusy(false)
      }
    }
    void refreshDevice()
    document.addEventListener('visibilitychange', refreshDevice)
    window.addEventListener('focus', refreshDevice)
    return () => {
      active = false
      unsubscribe()
      document.removeEventListener('visibilitychange', refreshDevice)
      window.removeEventListener('focus', refreshDevice)
    }
  }, [native, userId, server, updateTest])

  const id = test?.id
  const polling = !native && pending(test)
  useEffect(() => {
    if (!polling || !id) return
    let active = true
    let reading = false
    let timer
    const isCurrent = scope.current

    function arm() {
      clearTimeout(timer)
      if (active && visible() && isCurrent?.()) timer = setTimeout(refresh, POLL_MS)
    }

    async function refresh() {
      if (!active || !visible() || !isCurrent?.() || reading) return
      if (action.current || Date.now() - lastRead.current < 1000) { arm(); return }
      clearTimeout(timer)
      lastRead.current = Date.now()
      reading = true
      const version = revision.current
      const accepts = () => active && isCurrent() && version === revision.current
      try {
        const next = readTest(await api(testUrl(id), testReadOptions), id)
        if (accepts()) { updateTest(next); setProblem('') }
      } catch (error) {
        if (accepts()) {
          if (error?.status === 404 || error?.status === 409) updateTest(null)
          setProblem(problemOf(error))
        }
      } finally {
        reading = false
        arm()
      }
    }

    function wake() {
      clearTimeout(timer)
      if (visible()) void refresh()
    }

    arm()
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('focus', wake)
    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
    }
  }, [id, polling, updateTest])

  async function change(cancel = false) {
    const isCurrent = scope.current
    if (disabled || action.current || !isCurrent?.()) return
    action.current = isCurrent
    revision.current++
    setBusy(true)
    setProblem('')
    try {
      let next
      if (native) {
        const alerts = await import('../lib/reminder-lock-test.js')
        if (!isCurrent()) return
        if (cancel) {
          await alerts.cancelNativeReminderLockTest()
          next = { state: 'cancelled' }
        } else {
          const { scheduledAt, exact } = await alerts.scheduleNativeReminderLockTest()
          next = { state: 'scheduled', scheduledAt, exact }
        }
      } else if (cancel) {
        next = readTest(await api(testUrl(test.id), { method: 'DELETE', timeout: MAX_REQUEST_MS }), test.id)
      } else {
        const device = await currentPushTestDevice()
        if (!isCurrent()) return
        if (!device) { setProblem(problemOf({ code: 'push-test-subscription' })); return }
        next = readTest(await api(ENDPOINT, { method: 'POST', body: JSON.stringify(device), timeout: MAX_REQUEST_MS }))
      }
      if (isCurrent()) updateTest(next)
    } catch (error) {
      if (isCurrent()) {
        if (error?.status === 404 || error?.status === 409) updateTest(null)
        setProblem(problemOf(error, native))
      }
    } finally {
      if (action.current === isCurrent) action.current = null
      if (isCurrent()) setBusy(false)
    }
  }

  if (!subscribed && !test && !problem) return null
  const awaiting = pending(test)
  const message = native && test?.state === 'scheduled'
    ? 'O aparelho agendou o teste. Bloqueie a tela agora e confira se o aviso aparece.' + (test.exact === false ? ' Ele pode levar mais tempo neste Android.' : '')
    : native && test?.state === 'cancelled' ? 'O aparelho aceitou o pedido de cancelamento do teste.' : STATUS[test?.state]
  return <div style={{ display: 'grid', gap: 8 }}>
    <p className="small muted" id={descriptionId} style={{ margin: 0 }}>
      Agende um aviso para daqui a 20 segundos e bloqueie a tela para conferir.
    </p>
    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      {subscribed && <Button type="button" size="sm" icon="bell" style={touchTarget} disabled={disabled || busy || (!native && awaiting)}
        aria-describedby={descriptionId} aria-busy={busy} onClick={() => change()}>Testar com tela bloqueada</Button>}
      {test?.state === 'scheduled' && <Button type="button" size="sm" style={touchTarget} disabled={disabled || busy}
        onClick={() => change(true)}>Cancelar teste</Button>}
    </div>
    <div role="status" className="small">{message}</div>
    {problem && <div role="alert" className="small">{problem}</div>}
  </div>
}

export default function ReminderLockTest({ native = false, disabled = false }) {
  const userId = useStore(store => store.user?.id)
  const server = useStore(store => store.sync?.server)
  const enabled = useStore(store => !store.tourSandbox && (native || store.config?.pushLockScreenTest === true))
  if (!userId || !enabled) return null
  return <LockTest key={JSON.stringify([native, userId, server])} {...{ native, userId, server, disabled }} />
}
