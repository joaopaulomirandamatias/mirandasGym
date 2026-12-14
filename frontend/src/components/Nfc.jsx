// NFC stickers (v1.4.4): writing one (Settings → NFC stickers, an exercise's details) and doing
// what a tapped one asks. What a sticker says and the routing rules: lib/nfc-tags.js; the
// device side: lib/nfc.js. Our own stickers only: nothing here touches a gym's access card.
import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { getLang, t } from '../lib/i18n.js'
import { todayISO, exerciseNameText } from '../lib/format.js'
import { EXIDX } from '../lib/exercises.js'
import { basicCatalogueMessage, exerciseSelectionAllowed } from '../lib/plan-exercise-access.js'
import { nav, navToWorkout } from '../lib/nav.js'
import { platformNow } from '../lib/platform-now.js'
import { tagUrl, parseTagUrl, routeTag, tagDebouncer, budboostNfcHashTag, TAG_PATH } from '../lib/nfc-tags.js'
import { nfcSupport, writeTag, readTag, cancelWrite, onTagLink } from '../lib/nfc.js'
import { BUD_BRANDING, BUDBOOST_ORIGIN } from '../lib/brand.js'
import { BUDBOOST_SERVER } from '../lib/budboost.js'
import { clearSharedLink, pendingSharedLink, rememberSharedLink } from '../lib/shared-link-intent.js'
import { autoGymHere } from '../lib/gym-auto.js'
import { freestyleConfig, pickedExerciseConfig, supersetUnits } from '../lib/history.js'
import { insertionIndexAfterCurrentUnit } from '../lib/supersetFlow.js'
import { buildSessionEntry, builtOutOfProgression } from '../lib/session-start.js'
import { joinSessionNoProg } from '../lib/session-noprog.js'
import { sessionHistory } from '../lib/backfill.js'
import { startFlow, confirmSheet, exerciseDetailSheet } from '../sheets.jsx'
import { Button, Section, Row } from './ui.jsx'
import Icon from './Icon.jsx'

const ui = () => useUI.getState()

/** Whether this device can write a sticker: false until known, so the rows never flash. */
export function useNfcSupported() {
  const [ok, setOk] = useState(false)
  useEffect(() => {
    let gone = false
    nfcSupport().then(r => { if (!gone) setOk(!!r?.supported) }).catch(() => {})
    return () => { gone = true }
  }, [])
  return ok
}

const errorText = code => ({
  'read-only': t('This sticker is locked. Try a blank one.'),
  'too-small': t('This sticker is too small. NTAG213 or bigger works.'),
  disabled: t('NFC is off. Turn it on in your phone’s settings and try again.'),
  denied: t('openGym isn’t allowed to use NFC here.'),
  unsupported: t('This sticker can’t hold a link. Try an NTAG sticker.'),
}[code] || t('That didn’t work. Hold your phone still on the sticker and try again.'))

// The write step both sheets share: one button, then "hold it there", then done.
export function WriteSticker({ url, close }) {
  const [step, setStep] = useState('idle') // idle | waiting | done | error
  const [err, setErr] = useState('')
  const live = useRef(true)
  const ios = platformNow() === 'ios'
  useEffect(() => () => { live.current = false; cancelWrite() }, [])
  const go = () => {
    setStep('waiting'); setErr('')
    writeTag(url, { alert: t('Hold the top of your iPhone near the sticker.'), done: t('Sticker ready.') })
      .then(() => { quietAfterWrite(); if (live.current) setStep('done') })
      .catch(e => {
        if (!live.current) return
        if (e?.code === 'cancelled') { setStep('idle'); return }
        setErr(errorText(e?.code)); setStep('error')
      })
  }
  if (step === 'done') return <>
    <div className="row" style={{ gap: 8, margin: '14px 0 6px' }}><Icon name="checkCircle" style={{ color: 'var(--acc-ink)' }} /><b>{t('Sticker ready. Tap it with your phone to try it.')}</b></div>
    <Button variant="primary" onClick={close}>{t('Done')}</Button>
  </>
  return <>
    {step === 'waiting' && !ios && <div className="row" style={{ gap: 8, margin: '14px 0 6px' }}><Icon name="nfc" /><span>{t('Hold the back of your phone to the sticker.')}</span></div>}
    {step === 'error' && <div className="small" role="alert" style={{ color: 'var(--red)', margin: '12px 0 4px' }}>{err}</div>}
    {step === 'waiting' && !ios
      ? <Button onClick={() => { cancelWrite(); setStep('idle') }}>{t('Cancel')}</Button>
      : <Button variant="primary" icon="nfc" style={{ marginTop: 10 }} disabled={step === 'waiting'} onClick={go}>{step === 'error' ? t('Try again') : t('Write sticker')}</Button>}
    <div className="small dim" style={{ marginTop: 10 }}>{t('Any blank NTAG sticker works. Writing replaces what was on it.')}</div>
  </>
}

function StickerSetup({ close }) {
  const S = useStore(s => s.S)
  const cards = S.checkIn !== false && Array.isArray(S.gymCards) ? S.gymCards : []
  const [mode, setMode] = useState('start')
  const [card, setCard] = useState(() => (cards.some(c => c.id === S.lastGymCardId) ? S.lastGymCardId : cards[0]?.id) || null)
  const checkin = mode === 'checkin' && cards.length > 0
  const url = tagUrl({ kind: 'checkin', start: !checkin, card: checkin && cards.length > 1 ? card : null })
  return <>
    <h3>{t('Set up an NFC sticker')}</h3>
    <div className="small muted" style={{ marginBottom: 10 }}>{t('Put it on your locker, your bag or the gym door. One tap with your phone and you’re in.')}</div>
    <Section title={t('When you tap it')}>
      <Row icon="play" iconTint="var(--green)" title={t('Start today’s workout')}
        subtitle={t('Starts what’s planned for today, or opens the one already running.')}
        accessory={mode === 'start' || !cards.length ? 'check' : 'none'} onClick={() => setMode('start')} />
      {cards.length > 0 && <Row icon="qr" iconTint="var(--blue)" title={t('Just check in')}
        subtitle={t('Shows your gym membership code, ready for the scanner.')}
        accessory={checkin ? 'check' : 'none'} onClick={() => setMode('checkin')} />}
    </Section>
    {checkin && cards.length > 1 && <Section title={t('Which code')}>
      {cards.map(c => <Row key={c.id} title={c.label || t('Gym card')} accessory={card === c.id ? 'check' : 'none'} onClick={() => setCard(c.id)} />)}
    </Section>}
    <WriteSticker key={url} url={url} close={close} />
  </>
}
export const nfcStickerSheet = () => ui().openSheet(close => <StickerSetup close={close} />)

const nfcText = (pt, en) => getLang().split('-')[0] === 'pt' ? pt : en
export const nfcReadLabel = () => nfcText('Ler adesivo NFC', 'Read NFC sticker')

function ReadSticker({ close }) {
  const pending = useRef(null)
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const cancel = () => {
    if (!pending.current) return
    pending.current = null
    void cancelWrite()
  }
  useEffect(() => cancel, [])
  const go = async () => {
    if (pending.current) return
    const scope = nfcScope()
    if (!scopeCurrent(scope)) return
    const attempt = {}
    pending.current = attempt
    setReading(true)
    setError('')
    try {
      const url = await readTag({ alert: t('Hold the top of your iPhone near the sticker.'),
        done: nfcText('Adesivo lido.', 'Sticker read.') })
      if (pending.current !== attempt || !scopeCurrent(scope)) return
      if (!parseTagUrl(url)) {
        setError(nfcText('Este adesivo não contém um link de treino reconhecido.', 'This sticker does not contain a recognized workout link.'))
        return
      }
      pending.current = null
      close()
      handleTagLink(url, Date.now(), () => scopeCurrent(scope))
      quietAfterWrite()
    } catch (e) {
      if (pending.current === attempt && scopeCurrent(scope) && e?.code !== 'cancelled') setError(errorText(e?.code))
    } finally {
      if (pending.current === attempt) { pending.current = null; setReading(false) }
    }
  }
  return <>
    <h3>{nfcReadLabel()}</h3>
    <p className="small muted">{platformNow() === 'ios' ? t('Hold the top of your iPhone near the sticker.') : t('Hold the back of your phone to the sticker.')}</p>
    {error && <p className="small" role="alert">{error}</p>}
    {reading
      ? <Button onClick={() => { cancel(); setReading(false) }}>{t('Cancel')}</Button>
      : <Button variant="primary" icon="nfc" onClick={go}>{error ? t('Try again') : t('Scan')}</Button>}
  </>
}

export const nfcReadSheet = () => ui().openSheet(close => <ReadSticker close={close} />)

function ExerciseSticker({ ex, close }) {
  return <>
    <h3>{t('NFC sticker for this exercise')}</h3>
    <div className="small muted" style={{ marginBottom: 6 }}>{t('Stick it on the machine. Tap it during a workout to jump to {0}, or to add it.', exerciseNameText(ex))}</div>
    <WriteSticker url={tagUrl({ kind: 'exercise', id: ex.id })} close={close} />
  </>
}
export const nfcExerciseSheet = ex => ui().openSheet(close => <ExerciseSticker ex={ex} close={close} />)

/* ---------------- a tapped sticker ---------------- */

// Adds the machine's exercise after the current one, as the workout's own Add does with its
// quick "+": the routine block it lands in decides its prescription, freestyle repeats last time.
export function addExerciseToSession(id) {
  const store = useStore.getState()
  if (!exerciseSelectionAllowed(store, EXIDX[id])) { ui().toast(basicCatalogueMessage()); return -1 }
  let added = -1
  store.update(s => {
    const A = s.active
    if (!A || !Array.isArray(A.entries)) return
    const curEntry = A.entries[A.cur]
    const curRid = curEntry?.rid
    const routine = curRid ? (s.routines || []).find(r => r.id === curRid) : null
    const noProg = !!routine && builtOutOfProgression(curEntry, routine)
    const cfg = routine ? pickedExerciseConfig(id, undefined, s) : freestyleConfig(sessionHistory(s), { id, ...pickedExerciseConfig(id, undefined, s) })
    const built = buildSessionEntry(s, id, cfg, routine, curEntry)
    const at = insertionIndexAfterCurrentUnit(supersetUnits(A.entries), A.cur, A.entries.length)
    A.entries.splice(at, 0, joinSessionNoProg(A, { id, ...built, ...(curRid ? { rid: curRid, addedInSession: true } : {}), ...(noProg ? { noProg: true } : {}) }))
    A.cur = at
    added = at
  })
  if (added >= 0) ui().shiftRestOwner?.(added, 1)
  return added
}

const toWorkout = () => { if (!String(globalThis.location?.hash || '').startsWith('#/workout')) navToWorkout() }
const nameOf = id => exerciseNameText(EXIDX[id] || { id, n: id })
let fresh = tagDebouncer()
let freshIncoming = tagDebouncer({ sameMs: 5000 })
// The phone is still on the sticker it just wrote: Android hands that sticker to the app again the
// moment the write lets go of it, and a fresh sticker should not start a workout there and then.
const QUIET_MS = 4000
let quietUntil = 0
const quietAfterWrite = (now = Date.now()) => { quietUntil = now + QUIET_MS }

function nfcScope(store = useStore.getState()) {
  return { user: store.user ?? null, server: store.sync?.server ?? null }
}

function scopeCurrent(scope) {
  const store = useStore.getState()
  const current = nfcScope(store)
  return store.ready !== false && !store.sync?.held && !store.sync?.auth && !store.tourSandbox &&
    scope.user === current.user && scope.server === current.server
}

/** Does what the sticker behind `url` asks. Answers false for a link that is not one of ours. */
export function handleTagLink(url, now = Date.now(), validate) {
  const tag = parseTagUrl(url)
  if (!tag) return false
  if ((validate && !validate()) || now < quietUntil || !fresh(url, now)) return true
  const store = useStore.getState()
  const S = store.S
  const r = routeTag(S, tag, { today: todayISO(), hasExercise: id => !!EXIDX[id] })
  // A check-in sticker at a place linked to an equipment profile switches to that gym (#808). A
  // start sticker gets there through beginWorkout, which does the same.
  if (tag.kind === 'checkin' && r.do !== 'start') autoGymHere(validate ? { validate } : undefined)
  switch (r.do) {
    case 'start':
      if (validate) startFlow(r.ids, { validate })
      else startFlow(r.ids)
      break
    case 'open-workout':
    case 'open-start': toWorkout(); break
    case 'checkin':
      if (r.card && r.card !== S.lastGymCardId) useStore.getState().update(s => { s.lastGymCardId = r.card })
      nav('/checkin')
      break
    case 'jump':
      useStore.getState().update(s => { if (s.active?.entries?.[r.idx]) s.active.cur = r.idx })
      toWorkout()
      ui().toast(nameOf(S.active.entries[r.idx]?.id))
      break
    case 'offer-add': {
      toWorkout()
      if (!exerciseSelectionAllowed(store, EXIDX[r.id])) { ui().toast(basicCatalogueMessage()); break }
      const name = nameOf(r.id)
      const owner = store.user?.id
      const session = S.active
      confirmSheet({
        title: t('Add {0}?', name), message: t('It isn’t in this workout yet.'), confirmText: t('Add to this workout'),
        onConfirm: () => {
          if (validate && !validate()) return
          const current = useStore.getState()
          const active = current.S.active
          if (current.user?.id !== owner || !active || active.id !== session.id || active.start !== session.start) return
          if (addExerciseToSession(r.id) >= 0) ui().toast(t('“{0}” added', name))
        },
      })
      break
    }
    case 'details': exerciseDetailSheet(EXIDX[r.id]); break
    case 'unknown-exercise': ui().toast(t('This sticker is for an exercise you don’t have.')); break
    default: return false
  }
  return true
}

function offerTag(url, validate) {
  const tag = parseTagUrl(url)
  if (!tag || !validate()) return
  const store = useStore.getState()
  const route = routeTag(store.S, tag, { today: todayISO(), hasExercise: id => !!EXIDX[id] })
  const action = tag.kind === 'exercise'
    ? nfcText('Abrir exercício', 'Open exercise')
    : route.do === 'checkin' ? nfcText('Mostrar código da academia', 'Show gym membership code')
      : route.do === 'start' ? t('Start today’s workout') : nfcText('Abrir treinos', 'Open workouts')
  const exercise = tag.kind === 'exercise' ? EXIDX[route.id ?? store.S.active?.entries?.[route.idx]?.id] : null
  confirmSheet({
    title: action,
    message: exercise ? exerciseNameText(exercise) : nfcText('Confirme para usar o adesivo no perfil atual.', 'Confirm to use this sticker with the current profile.'),
    onConfirm: () => handleTagLink(url, Date.now(), validate),
  })
}

const RETURN_PAGES = new Set(['/', '/entrar', '/cadastro', '/home', TAG_PATH])

function tagFromBrowserRoute(pathname, search, hash) {
  if (pathname !== TAG_PATH || hash) return null
  const fragment = `#${pathname}${search}`
  return budboostNfcHashTag(fragment) ? `${BUDBOOST_ORIGIN}${TAG_PATH}${fragment}` : null
}

/**
 * Listens for sticker links for the whole app. One that arrives before the app is set up (a cold
 * start, the sign-in screen) waits until it is.
 */
export function useNfcTagLinks(ready, { location, leaveRoute, branded = BUD_BRANDING } = {}) {
  const readyRef = useRef(ready)
  const leaveRef = useRef(leaveRoute)
  const pending = useRef(null)
  readyRef.current = ready
  leaveRef.current = leaveRoute
  const run = ({ url, scope, bootBinding }) => {
    const activeScope = scope ?? nfcScope()
    if (bootBinding && (activeScope.user?.id !== bootBinding.uid || activeScope.server !== bootBinding.server)) return
    const validate = () => readyRef.current && scopeCurrent(activeScope)
    if (branded && /^https?:/i.test(url)) offerTag(url, validate)
    else if (branded) handleTagLink(url, Date.now(), validate)
    else handleTagLink(url)
  }
  useEffect(() => onTagLink(url => {
    if (!parseTagUrl(url)) return false
    const now = Date.now()
    if (now < quietUntil || !freshIncoming(url, now)) return true
    const store = useStore.getState()
    const scope = nfcScope(store)
    // Mobile boot replaces the cached user and loads the paired server. Keep the expected
    // identity until then, then bind the confirmation to the exact authenticated session.
    const bootBinding = branded && store.ready === false && scope.user
      ? { uid: scope.user.id, server: scope.server ?? BUDBOOST_SERVER }
      : null
    const item = { url, scope: scope.user && !bootBinding ? scope : null, bootBinding }
    if (readyRef.current) run(item)
    else pending.current = item
    return true
  }), [branded])
  const { pathname, search = '', hash = '', key } = location ?? {}
  useEffect(() => {
    if (!branded || !pathname) return
    if (pathname !== TAG_PATH) {
      if (!RETURN_PAGES.has(pathname)) {
        clearSharedLink('nfc')
        if (pending.current?.fromBrowser) pending.current = null
      }
      return
    }
    const url = tagFromBrowserRoute(pathname, search, hash)
    if (!url) {
      clearSharedLink('nfc')
      if (pending.current?.fromBrowser) pending.current = null
    } else if (freshIncoming(url)) {
      const store = useStore.getState()
      const scope = nfcScope(store)
      const confirmed = !!scope.user && store.ready !== false
      pending.current = { url, scope: confirmed ? scope : null, fromBrowser: true }
      if (confirmed) clearSharedLink('nfc')
      else rememberSharedLink('nfc', url)
    }
    leaveRef.current?.()
  }, [branded, pathname, search, hash, key])
  useEffect(() => {
    if (!ready) return
    const remembered = branded && RETURN_PAGES.has(pathname) && pendingSharedLink('nfc')
    const item = pending.current ?? (parseTagUrl(remembered) ? { url: remembered, scope: null } : null)
    if (!item) return
    pending.current = null
    if (branded) clearSharedLink('nfc')
    run(item)
  }, [ready, branded, pathname, search, hash, key])
}

export function _resetNfcRunForTests() {
  fresh = tagDebouncer()
  freshIncoming = tagDebouncer({ sameMs: 5000 })
  quietUntil = 0
}
