import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { t } from '../lib/i18n.js'
import { createTrainerClass, deleteTrainerClass, getTrainerClass, getTrainerClasses, trainerError, updateTrainerClass } from '../lib/trainer-api.js'
import { confirmSheet } from '../sheets.jsx'
import { Button, Check, Row, Section, TextField } from './ui.jsx'
import { AssignSheet } from './TrainerSheets.jsx'
import { reviewText } from './trainer-review-text.js'
import { classText as ct } from './trainer-class-text.js'

const messages = {
  'no-class': 'This class is unavailable.',
  'class-changed': 'Class changed. Check the updated list before saving.',
  'class-members': 'Choose active students once per class.',
  'class-limit': 'You can create up to 30 classes.',
}
const classError = e => messages[e?.data?.code] ? ct(messages[e.data.code]) : trainerError(e)
const canAssign = m => m.levels?.plans === 'apply' || m.levels?.plans === 'suggest'

function Frequency({ review }) {
  if (!review || review.status === 'unknown') return <span className="tr-tile-s">{reviewText('Unknown frequency')}</span>
  return <>
    <span className="tr-tile-s">{ct('{0} workout days · {1} in the previous period', review.recentDays, review.previousDays)}</span>
    {review.status === 'low' && <span className="tr-pill warn">{reviewText('Low frequency')}</span>}
  </>
}

export default function TrainerClasses({ close }) {
  const { toast, openSheet } = useUI()
  const uid = useStore(s => s.user?.id)
  const server = useStore(s => s.sync?.server)
  const owner = useRef({ uid, server })
  const readVersion = useRef(0)
  const [classes, setClasses] = useState(null)
  const [detail, setDetail] = useState(null)
  const [draft, setDraft] = useState(null)
  const [picked, setPicked] = useState([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const browse = () => getTrainerClasses().then(r => { setClasses(r.classes); setError(null) }).catch(e => setError(classError(e)))
  const readClass = async id => {
    const version = ++readVersion.current
    try {
      const result = await getTrainerClass(id)
      if (version !== readVersion.current) return
      setDetail(result)
      const stillAssignable = new Set(result.members.filter(canAssign).map(m => m.grantId))
      setPicked(old => old.filter(grantId => stillAssignable.has(grantId)))
      setError(null)
    } catch (e) {
      if (version !== readVersion.current) return
      if (e?.data?.code === 'no-class') { setDetail(null); setDraft(null); await browse() }
      setError(classError(e))
    }
  }
  useEffect(() => { browse() }, [])

  const showClass = async id => {
    setBusy(true)
    await readClass(id)
    setBusy(false)
  }
  const back = () => { readVersion.current++; setDetail(null); setDraft(null); setPicked([]); browse() }
  const edit = () => setDraft({ ...detail.class, grantIds: detail.members.map(m => m.grantId) })
  const toggleMember = candidate => setDraft(old => {
    if (old.grantIds.includes(candidate.grantId)) return { ...old, grantIds: old.grantIds.filter(id => id !== candidate.grantId) }
    const other = new Set(detail.eligible.filter(m => m.member.id === candidate.member.id).map(m => m.grantId))
    const grantIds = old.grantIds.filter(id => !other.has(id))
    return grantIds.length < 200 ? { ...old, grantIds: [...grantIds, candidate.grantId] } : old
  })

  const save = async () => {
    if (!draft.name.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const { id, revision, name, grantIds } = draft
      const result = id ? await updateTrainerClass({ id, revision, name, grantIds }) : await createTrainerClass(name)
      setDraft(null)
      toast(ct('Class saved'))
      await readClass(result.class.id)
    } catch (e) {
      if (e?.data?.code === 'class-changed' || e?.data?.code === 'class-members') { setDraft(null); await readClass(draft.id) }
      setError(classError(e))
    } finally { setBusy(false) }
  }
  const remove = () => confirmSheet({
    title: ct('Delete class?'), message: ct('Students keep their individual connections and training plans.'),
    confirmText: ct('Delete class'), danger: true,
    onConfirm: async () => {
      setBusy(true)
      try { await deleteTrainerClass(detail.class); toast(ct('Class deleted')); back() }
      catch (e) { await readClass(detail.class.id); setError(classError(e)) }
      finally { setBusy(false) }
    },
  })
  const pick = grantId => setPicked(old => old.includes(grantId) ? old.filter(id => id !== grantId) : old.length < 50 ? [...old, grantId] : old)
  const assignable = detail?.members.filter(m => picked.includes(m.grantId) && canAssign(m)) || []
  const assign = () => openSheet(end => <AssignSheet classId={detail.class.id} members={assignable} close={end} done={() => readClass(detail.class.id)} />)

  if (owner.current.uid !== uid || owner.current.server !== server) return null

  return <>
    <h3>{detail?.class.name || ct('Classes')}</h3>
    {error && <p role="alert" className="intg-lead">{error}</p>}
    {draft ? <>
      <label className="intg-label" htmlFor="trainer-class-name">{ct('Class name')}</label>
      <TextField id="trainer-class-name" value={draft.name} maxLength={80} onChange={e => setDraft({ ...draft, name: e.target.value })} />
      {detail && <Section title={ct('Connected students')}>
        {detail.eligible.map(m => <Row key={m.grantId} title={m.member.name} subtitle={m.gym || t('Private client')}>
          <Check checked={draft.grantIds.includes(m.grantId)} onChange={() => toggleMember(m)} label={t('Select {0}', m.member.name)} />
        </Row>)}
      </Section>}
      <div className="tr-code-a">
        <Button variant="primary" onClick={save} disabled={busy || !draft.name.trim()}>{ct('Save class')}</Button>
        <Button onClick={() => setDraft(null)} disabled={busy}>{t('Cancel')}</Button>
      </div>
    </> : detail ? <>
      {detail.members.length === 0 && <p className="intg-lead">{ct('No active students in this class.')}{' '}{ct('Add connected students when you edit the class.')}</p>}
      {detail.members.length > 0 && <Section title={reviewText('Weekly review')} footer={ct('Select up to 50 students for each assignment.')}>
        {detail.members.map(m => <Row key={m.grantId} title={m.member.name} subtitle={<Frequency review={m.review} />}>
          {canAssign(m) ? <Check checked={picked.includes(m.grantId)} onChange={() => pick(m.grantId)} label={t('Select {0}', m.member.name)} />
            : <span className="tr-tile-s">{ct('Assignment permission required')}</span>}
        </Row>)}
      </Section>}
      <div className="tr-code-a">
        {detail.members.length > 0 && <Button variant="primary" onClick={assign} disabled={!assignable.length || busy}>{ct('Assign template')}</Button>}
        <Button onClick={edit} disabled={busy}>{ct('Edit class')}</Button>
        <Button onClick={remove} disabled={busy} className="tr-danger">{ct('Delete class')}</Button>
        <Button onClick={back} disabled={busy}>{t('Back')}</Button>
      </div>
    </> : <>
      {classes === null && !error && <p className="intg-lead">{t('Loading…')}</p>}
      {classes?.length === 0 && <p className="intg-lead">{ct('You have no classes yet.')}</p>}
      {classes?.length > 0 && <Section>
        {classes.map(c => <Row key={c.id} title={c.name} subtitle={ct('{0} students', c.memberCount)} accessory="chevron" onClick={busy ? undefined : () => showClass(c.id)} />)}
      </Section>}
      <div className="tr-code-a">
        {classes && <Button variant="primary" onClick={() => setDraft({ name: '' })} disabled={busy}>{ct('New class')}</Button>}
        {error && <Button onClick={browse}>{t('Try again')}</Button>}
        <Button onClick={close}>{t('Close')}</Button>
      </div>
    </>}
  </>
}
