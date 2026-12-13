import { useEffect, useId, useState } from 'react'
import { refreshTutorials, tutorialMedia } from '../lib/exercise-tutorials.js'
import { getLang, useLang } from '../lib/i18n.js'
import { Button } from './ui.jsx'
import './BudBoostExerciseTutorial.css'

export default function BudBoostExerciseTutorial({ exId, children }) {
  useLang()
  const panel = useId()
  const noteId = useId()
  const [published, setPublished] = useState(undefined)
  const [playing, setPlaying] = useState(null)
  const [failed, setFailed] = useState(false)
  const enabled = !!exId && import.meta.env.VITE_BUDBOOST_CATALOGUE_MEDIA !== '0'
  useEffect(() => {
    if (!enabled) return
    const update = refreshTutorials()
    if (!update) return
    let mounted = true
    update.then(list => { if (mounted) setPublished(list) })
    return () => { mounted = false }
  }, [enabled, exId])
  const available = enabled && tutorialMedia(exId, published)
  const media = available && playing?.id === exId && playing.media
  const open = !!media
  if (!available) return children

  const pt = getLang().startsWith('pt')
  const title = pt ? 'Vídeo tutorial do exercício' : 'Exercise video tutorial'

  function toggle() {
    setFailed(false)
    setPlaying(open ? null : { id: exId, media: available })
  }

  return <>
    {!open && children}
    <div className="budboost-exercise-tutorial">
      <Button type="button" size="sm" variant="tinted" icon={open ? 'xmark' : 'play'}
        aria-expanded={open} aria-controls={panel} onClick={toggle}>
        {open ? (pt ? 'Fechar vídeo tutorial' : 'Close video tutorial') : (pt ? 'Ver vídeo tutorial' : 'View video tutorial')}
      </Button>
      <div className="budboost-exercise-tutorial-player" id={panel} hidden={!open}>
        {open && <>
          {failed ? <p className="small muted" role="status">{pt ? 'O vídeo não carregou. Feche e abra o tutorial para tentar de novo.'
            : 'The video could not load. Close and reopen the tutorial to try again.'}</p>
            : <video src={`${media}.mp4`} poster={`${media}.webp`} width="540" height="960" controls playsInline preload="none"
              aria-label={title} aria-describedby={noteId} onError={() => setFailed(true)} />}
          <p id={noteId} className="small muted">{pt ? 'Os ângulos ilustram o movimento da animação.'
            : 'The angles illustrate the movement in the animation.'}</p>
        </>}
      </div>
    </div>
  </>
}
