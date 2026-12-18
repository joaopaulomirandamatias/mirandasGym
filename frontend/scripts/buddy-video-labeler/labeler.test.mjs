// @vitest-environment happy-dom
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import './reference.js'

const el = id => document.getElementById(id)
const video = content => new File([content], 'privado.webm', { type: 'video/webm' })
const digest = content => createHash('sha256').update(content).digest('hex')
let clip, create, release, click

beforeAll(async () => {
  const html = readFileSync(resolve(import.meta.dirname, 'index.html'), 'utf8')
  document.body.innerHTML = html.split('<body>')[1].split('</body>')[0]
  clip = el('clip')
  create = vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => blob instanceof File ? 'blob:clip' : 'blob:json')
  release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  Object.defineProperties(clip, {
    src: { writable: true, value: '' }, currentSrc: { get: () => clip.src },
    videoWidth: { value: 360 }, videoHeight: { value: 640 }, duration: { value: 4 },
    currentTime: { writable: true, value: 0 }, seeking: { writable: true, value: false },
    pause: { value: vi.fn() }, load: { value: () => { clip.currentTime = 0 } },
  })
  Object.defineProperty(el('file'), 'files', { writable: true, value: [] })
  await import('./labeler.js')
})
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('confirm', () => true)
  vi.stubGlobal('crypto', webcrypto)
})
afterEach(() => {
  el('close').click()
  vi.unstubAllGlobals()
})
afterAll(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function select(file) {
  el('file').files = [file]
  return el('file').onchange()
}
function metadata() {
  clip.dispatchEvent(new Event('loadedmetadata'))
  el('case').value = '17'
  el('case').dispatchEvent(new Event('input'))
}
function reject() {
  el('reject').click()
  el('reason').value = 'angle'
  el('reason').dispatchEvent(new Event('change'))
}
async function exportSample() {
  expect(el('checked').disabled).toBe(false)
  el('checked').click()
  el('download').click()
  const [blob] = create.mock.calls.at(-1)
  expect(blob.type).toBe('application/json')
  return JSON.parse(await blob.text())
}

it('permite revisar, exige confirmação e limpa o vídeo e o caso ao fechar', async () => {
  await select(video('synthetic'))
  metadata()
  expect(el('editor').disabled).toBe(false)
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
  const output = await exportSample()
  expect(click).toHaveBeenCalledTimes(1)
  expect(click.mock.instances[0].download).toBe('budboost-0405-caso-17.json')
  expect(output).toEqual({ exerciseId: '0405', samples: [
    { caseNumber: 17, durationSeconds: 4, videoSha256: digest('synthetic'), reference: { status: 'ok', reps: [{ start: 0, peak: 1.2, end: 2 }] } },
  ] })
  expect(document.body.textContent).not.toContain(digest('synthetic'))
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
})

it('descarta uma leitura atrasada ao trocar por outro vídeo de mesma duração ou ao fechar', async () => {
  for (const action of ['swap', 'close']) {
    const prior = video('clip-A')
    let resolve
    const wait = new Promise(done => { resolve = done })
    vi.spyOn(prior, 'arrayBuffer').mockReturnValueOnce(wait)
    const pending = select(prior)
    expect(el('preparing').hidden).toBe(false)
    expect(el('editor').disabled).toBe(true)
    expect(el('download').disabled).toBe(true)
    if (action === 'swap') {
      await select(video('clip-B'))
      metadata()
      reject()
    } else el('close').click()
    resolve(new TextEncoder().encode('clip-A').buffer)
    await pending
    expect(create.mock.calls.some(([source]) => source === prior)).toBe(false)
    if (action === 'swap') {
      expect((await exportSample()).samples[0]).toEqual({
        caseNumber: 17, durationSeconds: 4, videoSha256: digest('clip-B'), reference: { status: 'reject', reason: 'angle' },
      })
    } else {
      expect(el('editor').disabled).toBe(true)
      expect(el('download').disabled).toBe(true)
      expect(el('loaded').hidden).toBe(true)
    }
  }
})

it('uma falha tardia não interrompe o arquivo novo e a falta de Web Crypto impede a exportação', async () => {
  const prior = video('clip-A')
  let fail
  vi.spyOn(prior, 'arrayBuffer').mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
  const pending = select(prior)
  await select(video('clip-B'))
  metadata()
  reject()
  fail(new Error('private/path'))
  await pending
  expect(el('video-error').textContent).toBe('')
  expect(el('checked').disabled).toBe(false)
  el('checked').click()
  expect(el('download').disabled).toBe(false)
  vi.stubGlobal('crypto', undefined)
  await select(video('clip-C'))
  expect(el('video-error').textContent).toContain('Web Crypto')
  expect(el('editor').disabled).toBe(true)
  expect(el('download').disabled).toBe(true)
  expect(click).not.toHaveBeenCalled()
})
