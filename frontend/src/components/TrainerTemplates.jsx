import { useEffect, useId, useRef, useState } from 'react'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { t } from '../lib/i18n.js'
import { exLine } from '../lib/history.js'
import { createTrainerTemplate, deleteTrainerTemplate, exName, getTrainerTemplates, trainerError, updateTrainerTemplate } from '../lib/trainer-api.js'
import { confirmSheet } from '../sheets.jsx'
import { Button, Row, Section, SelectRow, TextField } from './ui.jsx'
import { templateText as tt } from './trainer-template-text.js'

export function templateError(error) {
  switch (error?.data?.code) {
    case 'template-changed': return tt('This template changed. Review the latest version.')
    case 'no-template': return tt('This template is unavailable.')
    case 'no-routine': return tt('Sync this routine before saving it as a template.')
    case 'template-limit': return tt('You can save up to 40 templates.')
    default: return trainerError(error)
  }
}

export function TemplatePreview({ template }) {
  const custom = (template.customEx || []).map(c => ({ ...c, name: c.n || c.name }))
  return <Section title={tt('Template preview')} footer={tt('Each student receives a new copy and chooses their own starting weights.')}>
    {(template.routine?.ex || []).map((slot, i) => <Row key={i} title={exName(slot.id, custom)} subtitle={exLine(slot, 'kg')} />)}
  </Section>
}

export default function TrainerTemplates({ close }) {
  const toast = useUI(s => s.toast)
  const routines = useStore(s => s.S.routines)
  const uid = useStore(s => s.user?.id)
  const server = useStore(s => s.sync?.server)
  const owner = useRef({ uid, server })
  const choices = (routines || []).filter(r => r?.id != null && r.ex?.length)
  const [templates, setTemplates] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const nameId = useId()
  const folderId = useId()
  const load = () => getTrainerTemplates().then(r => { setTemplates(r.templates || []); setLoadError(null) }).catch(e => setLoadError(templateError(e)))
  useEffect(() => { load() }, [])

  const newDraft = () => setDraft({ routineId: choices[0]?.id, name: choices[0]?.name || '', folder: '' })
  const chooseRoutine = key => {
    const src = choices.find(r => r.id === key)
    if (src) setDraft(x => ({ ...x, routineId: src.id, name: src.name }))
  }
  const finish = async (request, message) => {
    if (busy) return
    setBusy(true)
    try {
      await request()
      setDraft(null)
      toast(message)
      await load()
    } catch (e) {
      toast(templateError(e))
      if (e?.data?.code === 'template-changed' || e?.data?.code === 'no-template') { setDraft(null); await load() }
    } finally { setBusy(false) }
  }
  const save = () => {
    const fields = { name: draft.name.trim(), folder: draft.folder.trim() }
    return finish(() => draft.id
      ? updateTrainerTemplate({ id: draft.id, revision: draft.revision, ...fields })
      : createTrainerTemplate({ routineId: draft.routineId, ...fields }), tt('Template saved'))
  }
  const remove = () => confirmSheet({
    title: tt('Delete template?'), message: tt('Copies already assigned to students stay in their plans.'),
    confirmText: t('Delete'), danger: true,
    onConfirm: () => finish(() => deleteTrainerTemplate(draft), tt('Template deleted')),
  })

  const active = templates?.find(m => m.id === draft?.id)
  const folders = new Map()
  for (const model of templates || []) {
    const items = folders.get(model.folder) || []
    items.push(model)
    folders.set(model.folder, items)
  }

  if (uid !== owner.current.uid || server !== owner.current.server) return null

  return <>
    <h3>{tt('Workout templates')}</h3>
    {loadError && <><p role="alert" className="intg-lead">{loadError}</p><Button onClick={load}>{t('Try again')}</Button></>}
    {templates === null && !loadError && <p className="intg-lead">{t('Loading…')}</p>}
    {draft ? <>
      {!draft.id && <>
        <p className="intg-lead">{tt('Choose one of your synced routines to save as a template.')}</p>
        <Section><SelectRow title={t('Routine')} value={draft.routineId} options={choices.map(r => ({ value: r.id, label: r.name }))} onChange={chooseRoutine} /></Section>
      </>}
      <div className="intg-field">
        <label className="intg-label" htmlFor={nameId}>{tt('Template name')}</label>
        <TextField id={nameId} maxLength={80} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
      </div>
      <div className="intg-field">
        <label className="intg-label" htmlFor={folderId}>{tt('Folder (optional)')}</label>
        <TextField id={folderId} maxLength={40} value={draft.folder} onChange={e => setDraft({ ...draft, folder: e.target.value })} />
      </div>
      {active && <TemplatePreview template={active} />}
      <div className="tr-code-a">
        <Button variant="primary" onClick={save} disabled={busy || !draft.name.trim()}>{tt('Save template')}</Button>
        {active && <Button onClick={remove} disabled={busy} className="tr-danger">{t('Delete')}</Button>}
        <Button onClick={() => setDraft(null)} disabled={busy}>{t('Cancel')}</Button>
      </div>
    </> : templates && <>
      {!templates.length && <p className="intg-lead">{tt('No templates saved yet.')}</p>}
      {[...folders].sort(([a], [b]) => a.localeCompare(b)).map(([folder, items]) => <Section key={folder} title={folder || tt('Without folder')}>
        {items.sort((a, b) => a.name.localeCompare(b.name)).map(model => <Row key={model.id} title={model.name} accessory="chevron"
          subtitle={t('{0} exercises', model.routine?.ex?.length || 0)} onClick={() => setDraft({ id: model.id, revision: model.revision, name: model.name, folder: model.folder })} />)}
      </Section>)}
      {!choices.length && <p className="intg-lead">{tt('Start by creating a routine in your Plan tab.')}</p>}
      <div className="tr-code-a">
        {choices.length > 0 && <Button variant="primary" icon="plus" onClick={newDraft}>{tt('New template')}</Button>}
        <Button onClick={close}>{t('Close')}</Button>
      </div>
    </>}
  </>
}
