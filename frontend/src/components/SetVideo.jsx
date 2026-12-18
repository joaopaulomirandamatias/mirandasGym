// Your own form video of one set (lib/set-videos.js): filming it, playing it beside the set, and
// "Your form videos" of an exercise with two dates side by side.
//
// Filming is the file input every phone already knows: capture="environment" opens the camera
// straight into video (the WebView hands it to the system camera on Android and iOS), the other
// button the phone's videos. A picked file goes through the same ingest as a workout's photo
// (useMediaPicker: sniffed by its bytes, metadata scrubbed, held to the size and length caps,
// a poster made) and lands in the local store as pending. Nothing is transcoded: the camera's own
// file is kept as it is, so the caps are the only bound (docs/MEDIA.md says why).
//
// Playback follows a form check: muted, looping, inline, with the browser's controls, a 0.5x
// switch to see the bottom of a squat, and full screen on a tap. Files show from the local store
// only, fetched there first when signed in (useMediaUrl); a video kept on the phone that filmed
// it is never asked for anywhere else.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { getLang, t } from '../lib/i18n.js'
import { canReviewSet } from '../lib/buddy-video.js'
import BuddyVideoReview from './BuddyVideoReview.jsx'
import { BuddyVideoCompare, usePairReview } from './BuddyVideoCompare.jsx'
import BuddyPoseOverlay from './BuddyPoseOverlay.jsx'
import { fmtClip } from '../lib/media-refs.js'
import { limitsFrom } from '../lib/media-limits.js'
import { setLabel } from '../lib/history.js'
import { speedUnitOf } from '../lib/speed.js'
import { exOr } from '../lib/exercises.js'
import { fmtDate, fmtNum, exerciseNameText } from '../lib/format.js'
import {
  attachSetVideo, detachSetVideo, removeSavedSetVideo, filmsLocally, filmSecCap, formVideosFor,
  defaultComparePair, toggleCompare, WORKOUT_SET_VIDEOS_MAX, PHONE_VIDEO_SEC
} from '../lib/set-videos.js'
import { useMediaPicker } from './CustomMediaField.jsx'
import { useMediaUrl, CustomThumb } from './CustomMedia.jsx'
import { Button, Row, Switch } from './ui.jsx'
import Icon from './Icon.jsx'
import { isOn } from '../lib/modules.js'

const toast = m => useUI.getState().toast(m)
const openSheet = (render, opts) => useUI.getState().openSheet(render, opts)

// iOS plays a video inline and unasked only when it is muted from the start, and React writes
// `muted` too late for that check (see CustomMedia.jsx), so the attribute goes on by hand.
const mute = el => {
  if (!el) return
  el.muted = true
  el.defaultMuted = true
  el.setAttribute('muted', '')
}

/* ------------------------------------------------------------------ filming ------------- */

/**
 * The sheet "Film this set" opens: record or pick a video for set `at` ({ entry, set }) of the
 * session in progress. The one place that says where the videos go and that they stay private.
 */
export function filmSetSheet(at, title) {
  openSheet(close => <FilmSetSheet at={at} title={title} close={close} />)
}

function FilmSetSheet({ at, title, close }) {
  const S = useStore(s => s.S)
  const user = useStore(s => s.user)
  const config = useStore(s => s.config)
  const update = useStore(s => s.update)
  const { pick, busy, busyLabel, warning, note, storable } = useMediaPicker()
  const cam = useRef(null)
  const lib = useRef(null)
  const pilot = canReviewSet(user, S.active?.entries?.[at.entry]?.id)
  const cap = filmSecCap(limitsFrom(config))
  const sec = pilot ? Math.min(PHONE_VIDEO_SEC, cap) : cap
  const pt = getLang().startsWith('pt')
  // Recording a review must never opt the rest of the workout into uploads.
  const [syncThisClip, setSyncThisClip] = useState(false)
  const local = pilot ? !syncThisClip || !config?.media?.sets : filmsLocally(S, user, config)
  const localLabel = pilot
    ? (pt ? 'Manter este vídeo só neste aparelho' : 'Keep this video on this device only')
    : t('Keep videos on this phone only')
  // The switch only means something where the videos would otherwise go up.
  const serverKeeps = !!user && !!config?.media?.sets
  const serverLacks = !!user && !!config && !config.media?.sets
  // A set video is kept here even where the server takes none (filmsLocally marks it), so only
  // a browser that cannot keep a file at all stops it.
  const canAdd = storable && !busy

  const onFile = async ev => {
    const file = ev.target.files && ev.target.files[0]
    ev.target.value = ''   // picking the same file again still fires onChange
    if (!file) return
    const got = await pick(file)
    if (!got) return
    if (got.kind !== 'video') { toast(t('That’s a photo. Pick a video for a set.')); return }
    const latest = useStore.getState()
    if (user?.id !== latest.user?.id || S.active?.id !== latest.S.active?.id ||
        S.active?.entries?.[at.entry]?.id !== latest.S.active?.entries?.[at.entry]?.id) {
      toast(t('That set is gone.'))
      close()
      return
    }
    let res
    update(s => { res = attachSetVideo(s, at, got, { local: pilot ? local : filmsLocally(s, user, config) }) })
    if (res === 'added' || res === 'replaced') { toast(t('Video saved with this set')); close() }
    else if (res === 'full') toast(t('Up to {0} set videos per workout.', WORKOUT_SET_VIDEOS_MAX))
    else { toast(t('That set is gone.')); close() }
  }

  return <div className="fv-sheet">
    <h3 style={{ marginBottom: 4 }}>{title}</h3>
    <div className="muted small" style={{ marginBottom: 12 }}>
      {pilot
        ? (pt
          ? 'Para a análise do Buddy, grave de frente e sem cortes. Enquadre só você, com o quadril e os dois braços visíveis até o alto. Até ' + sec + ' segundos.'
          : 'For a Buddy review, film from the front without cuts. Keep just yourself in view, including your hips and both arms all the way up. Up to ' + sec + ' seconds.')
        : t('Film from the side with your whole body in the frame. Up to {0} seconds.', sec)}
    </div>
    <div className="fv-film">
      <Button variant="primary" icon={busy ? undefined : 'camera'} disabled={!canAdd} onClick={() => cam.current?.click()}>
        {busy ? busyLabel : t('Record a video')}
      </Button>
      <Button icon="image" disabled={!canAdd} onClick={() => lib.current?.click()}>{t('Choose from your videos')}</Button>
    </div>
    <input ref={cam} type="file" accept="video/*" capture="environment" hidden onChange={onFile} />
    <input ref={lib} type="file" accept="video/*" hidden onChange={onFile} />
    {serverKeeps && <div className="card" style={{ padding: 0, margin: '12px 0 0' }}>
      <Row icon="phoneScreen" iconTint="var(--teal)" title={localLabel}
        subtitle={pilot
          ? (pt
            ? (local ? 'O BudBoost não vai enviar este vídeo ao servidor.' : 'Este vídeo será sincronizado com sua conta.')
            : (local ? 'BudBoost will not upload this video.' : 'This video will sync to your account.'))
          : (local ? t('New set videos are not uploaded to your server.') : t('Set videos go to your server like your photos.'))}>
        <Switch aria-label={localLabel} checked={local} disabled={busy}
          onChange={v => pilot ? setSyncThisClip(!v) : update(s => { if (v) s.formVideoLocal = true; else delete s.formVideoLocal })} />
      </Row>
    </div>}
    {serverLacks && <div className="small dim fv-note">{t('Your server doesn’t keep set videos, so this one stays on this phone.')}</div>}
    {warning && <div className="small dim fv-note">{warning}</div>}
    {note && !serverLacks && <div className="small dim fv-note">{note}</div>}
    <div className="small dim fv-note fv-private"><Icon name="lock" /><span>{pilot
      ? (pt
        ? 'A análise é opcional e acontece neste aparelho. O vídeo fica privado e não é enviado ao chat do Buddy nem ao seu personal.'
        : 'The review is optional and runs on this device. The video stays private and is never sent to Buddy chat or your trainer.')
      : t('Only for you. Your videos never go to the Coach, MCP, share cards, Wrapped or PDFs.')}</span></div>
  </div>
}

/* ------------------------------------------------------------------ playback ------------ */

// The stage takes the video's own shape (a phone films upright), between square-ish and 9:16, so
// it neither letterboxes an upright clip nor towers over the set rows for a landscape one.
const stageShape = m => {
  const r = m && m.width > 0 && m.height > 0 ? m.width / m.height : 3 / 4
  const k = Math.min(16 / 9, Math.max(9 / 16, r))
  return { aspectRatio: String(k), '--fv-r': k }
}

/**
 * One form video, playing: muted, looping, inline, with controls, 0.5x and full screen. `onRemove`
 * adds a Remove (asked once more), `onRefilm` a Film again. A video kept on another phone says so.
 */
export function FormVideoPlayer({ m, exId, label = '', onRemove, onRefilm, compact = false }) {
  const user = useStore(s => s.user)
  const elsewhere = m.local === true
  const main = useMediaUrl(m, { auto: !elsewhere })
  const poster = useMediaUrl(m.poster || null, { auto: !elsewhere })
  const ref = useRef(null)
  const [rate, setRate] = useState(1)
  const [asking, setAsking] = useState(false)
  useEffect(() => { if (ref.current) ref.current.playbackRate = rate }, [rate, main.url])
  const full = () => {
    const v = ref.current
    if (!v) return
    // iOS has no Fullscreen API on a video element, only its own player.
    if (typeof v.requestFullscreen === 'function') v.requestFullscreen().catch(() => {})
    else if (typeof v.webkitEnterFullscreen === 'function') v.webkitEnterFullscreen()
  }
  const missing = !main.url && main.status !== 'loading'
  return <div className={'fv-player' + (compact ? ' compact' : '')}>
    <div className="fv-stage" style={stageShape(m)}>
      {main.url
        ? <video ref={el => { ref.current = el; mute(el); if (el) el.playbackRate = rate }} src={main.url} poster={poster.url || undefined}
            playsInline autoPlay loop controls muted preload="auto" aria-label={label || t('Form video')} />
        : poster.url ? <img src={poster.url} alt="" draggable={false} /> : <div className="fv-x"><Icon name="play" /></div>}
      {!main.url && <div className="fv-msg" onClick={() => { if (!elsewhere) main.load() }}>
        {elsewhere && missing ? t('On the phone that filmed it') : main.status === 'loading' ? t('Loading…') : main.status === 'offline' ? t('You’re offline. Try again once you’re back online.') : missing ? t('This video isn’t on this device') : null}
      </div>}
    </div>
    <div className="fv-bar">
      <div className="fv-speed" role="group" aria-label={t('Playback speed')}>
        {[0.5, 1].map(r => <button key={r} type="button" className={'chip' + (rate === r ? ' on' : '')} aria-pressed={rate === r} onClick={() => setRate(r)} dir="ltr">{fmtNum(r)}×</button>)}
      </div>
      {m.dur != null && <span className="small dim" dir="ltr">{fmtClip(m.dur)}</span>}
      <span style={{ flex: 1 }} />
      {onRefilm && <button type="button" className="iconbtn" aria-label={t('Film again')} title={t('Film again')} onClick={onRefilm}><Icon name="camera" /></button>}
      {onRemove && <button type="button" className="iconbtn" aria-label={t('Remove video')} title={t('Remove video')} onClick={() => setAsking(a => !a)}><Icon name="trash" /></button>}
      <button type="button" className="iconbtn" aria-label={t('Full screen')} title={t('Full screen')} disabled={!main.url} onClick={full}><Icon name="expand" /></button>
    </div>
    {main.url && canReviewSet(user, exId) &&
      <BuddyVideoReview key={user.id + ':' + m.hash + ':' + main.url} url={main.url} player={ref} />}
    {asking && <div className="fv-ask">
      <span>{t('Remove this video?')}</span>
      <Button variant="ghost" size="sm" onClick={() => setAsking(false)}>{t('Cancel')}</Button>
      <Button variant="danger" size="sm" onClick={() => { setAsking(false); onRemove() }}>{t('Remove')}</Button>
    </div>}
  </div>
}

/** The small badge under a set row with a video: its length, and a tap that opens or closes the
 *  player right there. */
export function SetVideoBadge({ m, open, onToggle }) {
  return <button type="button" className={'fv-badge' + (open ? ' on' : '')} aria-expanded={open} onClick={onToggle}>
    <Icon name="camera" />
    <span>{t('Form video')}</span>
    {m.dur != null && <span className="dim" dir="ltr">{fmtClip(m.dur)}</span>}
    <Icon name={open ? 'chevronUp' : 'chevronDown'} />
  </button>
}

/** The player under a set of the session in progress, with Film again and Remove. */
export function ActiveSetVideo({ m, exId, at, label, refilmTitle }) {
  const update = useStore(s => s.update)
  return <div className="fv-inline">
    <FormVideoPlayer key={m.hash} m={m} exId={exId} label={label} compact
      onRefilm={() => filmSetSheet(at, refilmTitle)}
      onRemove={() => update(s => { detachSetVideo(s, at, m.hash) })} />
  </div>
}

/* ------------------------------------------------------------------ an exercise's videos */

const itemLabel = (it, exId, st) => setLabel(exId, it.row, it.w?.entries?.[it.entry]?.target, speedUnitOf(st))

/** Opens the set video `v` (workoutSetVideos) of the saved workout `w`, from its photos and videos. */
export function openWorkoutSetVideo(w, v) {
  const row = w?.entries?.[v.entry]?.sets?.[v.set]
  if (!row) return
  openSavedVideo({ key: v.entry + ':' + v.set, wid: w.id ?? null, w, d: w.d || '', start: w.start || 0, entry: v.entry, set: v.set, row, m: v.m }, v.exId)
}

/** One saved set video in a sheet of its own, with Remove. */
function openSavedVideo(it, exId) {
  openSheet(close => <SavedVideo it={it} exId={exId} close={close} />)
}
function SavedVideo({ it, exId, close }) {
  const S = useStore(s => s.S)
  const update = useStore(s => s.update)
  return <>
    <h3 style={{ marginBottom: 2 }}>{fmtDate(it.d, true, true)}</h3>
    <div className="muted small" style={{ marginBottom: 10 }}>{exerciseNameText(exOr(exId))} · {itemLabel(it, exId, S)}</div>
    <FormVideoPlayer m={it.m} exId={exId} label={fmtDate(it.d, true, true)}
      onRemove={() => { update(s => { removeSavedSetVideo(s, it.w, it.m.hash) }); close() }} />
  </>
}

/**
 * "Your form videos" of one exercise, newest first, in its history and its details: a tap plays
 * one, Compare puts two dates side by side (the newest and the oldest to start with). Nothing
 * while the exercise has none.
 */
// Form videos are a module (Settings → Modules): off, the section is gone; the videos stay.
export function FormVideosSection({ exId }) {
  const on = useStore(s => isOn(s.S, 'videos'))
  return on ? <FormVideosList exId={exId} /> : null
}

function FormVideosList({ exId }) {
  const S = useStore(s => s.S)
  const items = useMemo(() => formVideosFor(S, exId), [S.workouts, exId])
  const [picking, setPicking] = useState(false)
  const [sel, setSel] = useState([])
  if (!items.length) return null
  const tap = it => (picking ? setSel(toggleCompare(sel, it.key, items)) : openSavedVideo(it, exId))
  return <div className="fv-section">
    <h4 className="sec">{t('Your form videos')}</h4>
    <div className="fv-strip">
      {items.map(it => <button key={it.key} type="button" data-swipe-ignore
        className={'fv-tile' + (picking && sel.includes(it.key) ? ' pp-selected' : '')}
        aria-pressed={picking ? sel.includes(it.key) : undefined}
        aria-label={fmtDate(it.d, true, true) + ', ' + itemLabel(it, exId, S)} onClick={() => tap(it)}>
        <span className="fv-thumb"><CustomThumb ex={{ custom: true, media: it.m }} /><span className="wmedia-kind"><Icon name="play" /></span></span>
        <span className="fv-date">{fmtDate(it.d)}</span>
        <span className="fv-set">{itemLabel(it, exId, S)}</span>
      </button>)}
    </div>
    {items.length >= 2 && (picking
      ? <div className="row fv-pick">
          <Button size="sm" variant="primary" icon="sides" disabled={sel.length !== 2}
            onClick={() => openCompare(sel.map(k => items.find(x => x.key === k)), exId)}>{t('Compare')}</Button>
          <Button size="sm" variant="ghost" onClick={() => setPicking(false)}>{t('Cancel')}</Button>
          <span className="small dim">{t('Pick two dates')}</span>
        </div>
      : <Button size="sm" variant="tinted" icon="sides" style={{ marginTop: 8 }}
          onClick={() => { setPicking(true); setSel(defaultComparePair(items)) }}>{t('Compare two dates')}</Button>)}
  </div>
}

function openCompare(pair, exId) {
  if (pair.length !== 2 || pair.some(x => !x)) return
  openSheet(close => <CompareVideos pair={pair} exId={exId} close={close} />)
}

/**
 * Two dates side by side, newer first: both muted and looping, one set of controls for both —
 * restart together, 0.5x together, play and pause together — so the same moment of the lift
 * lines up.
 */
export function CompareVideos({ pair, exId }) {
  const S = useStore(s => s.S)
  const user = useStore(s => s.user)
  const owner = useRef(user?.id)
  // A sheet can outlive a sync, account switch or the removal of either recording.
  const current = useMemo(() => formVideosFor(S, exId).filter(it =>
    pair.some(original => it.key === original.key && it.m.hash === original.m.hash)
  ), [S.workouts, exId, pair])
  if (user?.id !== owner.current || current.length !== 2) return <p role="status">
    {getLang().startsWith('pt') ? 'Os vídeos selecionados não estão mais disponíveis.' : 'The selected videos are no longer available.'}
  </p>
  const key = JSON.stringify(current.map(it => [it.key, it.m.hash, it.m.local]))
  return <PairSources key={key} pair={current} exId={exId} invited={canReviewSet(user, exId)} />
}

function PairSources({ pair, exId, invited }) {
  const first = useMediaUrl(pair[0].m, { auto: pair[0].m.local !== true })
  const second = useMediaUrl(pair[1].m, { auto: pair[1].m.local !== true })
  // A new source or lost invitation disposes both the decoded results and any playback session.
  return <PairedVideos key={JSON.stringify([first.url, second.url, invited])}
    pair={pair} sources={[first, second]} exId={exId} invited={invited} />
}

function PairedVideos({ pair, sources, exId, invited }) {
  const S = useStore(s => s.S)
  const left = useRef(null), right = useRef(null)
  const refs = useMemo(() => [left, right], [])
  const [rate, setRate] = useState(1)
  const [paused, setPaused] = useState(false)
  const each = fn => refs.forEach(r => { if (r.current) fn(r.current) })
  const review = usePairReview(refs, setPaused)
  const canCompare = invited && sources.every(s => s.url)
  const different = pair[0].w !== pair[1].w && pair[0].m.hash !== pair[1].m.hash
  const control = (pause, restart = false) => {
    review.stop()
    setPaused(pause)
    each(v => {
      if (restart) v.currentTime = 0
      if (pause) v.pause()
      else v.play()?.catch?.(() => {})
    })
  }
  return <>
    <h3 style={{ marginBottom: 10 }}>{t('Compare two dates')}</h3>
    <div className="fv-compare">
      {pair.map((it, i) => <CompareSide key={it.key} it={it} main={sources[i]} vref={refs[i]} rate={rate}
        frames={review.points ? review.result?.sets[i].frames : null} label={itemLabel(it, exId, S)} />)}
    </div>
    <div className="fv-bar" style={{ justifyContent: 'center' }}>
      <button type="button" className="iconbtn" disabled={review.busy} aria-label={t('Restart both')} title={t('Restart both')} onClick={() => control(false, true)}><Icon name="reset" /></button>
      <button type="button" className="iconbtn" disabled={review.busy} aria-label={paused ? t('Play both') : t('Pause both')} onClick={() => control(!paused)}><Icon name={paused ? 'play' : 'pause'} /></button>
      <div className="fv-speed" role="group" aria-label={t('Playback speed')}>
        {[0.5, 1].map(r => <button key={r} disabled={review.busy} type="button" className={'chip' + (rate === r ? ' on' : '')} aria-pressed={rate === r} onClick={() => setRate(r)} dir="ltr">{fmtNum(r)}×</button>)}
      </div>
    </div>
    {canCompare && <BuddyVideoCompare review={review} different={different} />}
  </>
}

function CompareSide({ it, main, vref, rate, label, frames }) {
  const elsewhere = it.m.local === true
  const poster = useMediaUrl(it.m.poster || null, { auto: !elsewhere })
  useEffect(() => { if (vref.current) vref.current.playbackRate = rate }, [vref, rate])
  return <figure className="fv-side">
    <div className="fv-stage" style={stageShape(it.m)}>
      {main.url
        ? <video ref={el => { vref.current = el; mute(el) }} src={main.url} poster={poster.url || undefined}
            playsInline autoPlay loop muted preload="auto" aria-label={fmtDate(it.d, true, true) + ', ' + label} />
        : poster.url ? <img src={poster.url} alt="" draggable={false} /> : <div className="fv-x"><Icon name="play" /></div>}
      {frames?.length > 0 && <BuddyPoseOverlay player={vref} frames={frames} />}
      {!main.url && <div className="fv-msg">{elsewhere ? t('On the phone that filmed it') : main.status === 'loading' ? t('Loading…') : t('This video isn’t on this device')}</div>}
    </div>
    <figcaption><b>{fmtDate(it.d, true, true)}</b><span className="dim">{label}</span></figcaption>
  </figure>
}
