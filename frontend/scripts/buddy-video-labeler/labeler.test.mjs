// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import './reference.js'

it('permite revisar, exige confirmação e limpa o vídeo e o caso ao fechar', async () => {
  const html = readFileSync(resolve(import.meta.dirname, 'index.html'), 'utf8')
  document.body.innerHTML = html.split('<body>')[1].split('</body>')[0]
  const el = id => document.getElementById(id)
  const clip = el('clip')
  const file = new File(['synthetic'], 'privado.webm', { type: 'video/webm' })
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:clip').mockReturnValue('blob:json')
  const release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  vi.stubGlobal('confirm', () => true)
  Object.defineProperties(clip, {
    src: { writable: true, value: '' }, currentSrc: { get: () => clip.src },
    videoWidth: { value: 360 }, videoHeight: { value: 640 }, duration: { value: 4 },
    currentTime: { writable: true, value: 0 }, seeking: { writable: true, value: false },
    pause: { value: vi.fn() }, load: { value: () => { clip.currentTime = 0 } },
  })
  Object.defineProperty(el('file'), 'files', { value: [file] })
  try {
    await import('./labeler.js')
    el('file').dispatchEvent(new Event('change'))
    clip.dispatchEvent(new Event('loadedmetadata'))
    expect(el('editor').disabled).toBe(false)
    el('case').value = '17'
    el('case').dispatchEvent(new Event('input'))
    const mark = (key, seconds) => { clip.currentTime = seconds; el(key).click() }
    mark('start', 0)
    clip.seeking = true
    mark('peak', 1)
    expect(el('end').disabled).toBe(true)
    clip.seeking = false
    mark('peak', 1)
    mark('end', 2)
    expect(el('checked').disabled).toBe(true)
    el('save').click()
    expect(el('rows').children).toHaveLength(1)
    expect(el('checked').disabled).toBe(false)
    expect(el('download').disabled).toBe(true)
    el('checked').click()
    expect(el('download').disabled).toBe(false)
    el('rows').querySelector('.edit').click()
    expect(el('checked').checked).toBe(false)
    expect(el('download').disabled).toBe(true)
    mark('peak', 1.2)
    el('save').click()
    el('checked').click()
    el('download').click()
    expect(click).toHaveBeenCalledTimes(1)
    expect(click.mock.instances[0].download).toBe('budboost-0405-caso-17.json')
    const output = await create.mock.calls[1][0].text()
    expect(JSON.parse(output)).toEqual({ exerciseId: '0405', samples: [
      { caseNumber: 17, durationSeconds: 4, reference: { status: 'ok', reps: [{ start: 0, peak: 1.2, end: 2 }] } },
    ] })
    el('reject').click()
    expect(el('download').disabled).toBe(true)
    expect(el('checked').disabled).toBe(true)
    el('reason').value = 'angle'
    el('reason').dispatchEvent(new Event('change'))
    expect(el('checked').disabled).toBe(false)
    el('close').click()
    expect(release).toHaveBeenCalledWith('blob:clip')
    expect(el('case').value).toBe('')
    expect(el('rows').children).toHaveLength(0)
    expect(el('editor').disabled).toBe(true)
    expect(el('download').disabled).toBe(true)
  } finally {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.replaceChildren()
  }
})
