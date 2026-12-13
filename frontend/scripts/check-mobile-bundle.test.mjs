/* check-mobile-bundle.mjs: the guard `npm run build:mobile` runs after `cap sync`. The broken APK
 * it exists for had the web index.html (a second build into the same dist/) beside the mobile
 * chunks; these fixtures are that tree and the good one. */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMobileBundle, checkMobileMedia } from './check-mobile-bundle.mjs'
import tutorials from '../src/lib/budboost-exercise-tutorials.json' with { type: 'json' }
import wgerMedia from '../src/lib/wger-media.json' with { type: 'json' }

const MOBILE_HTML = '<head><meta name="opengym-flavor" content="mobile"><script type="module" crossorigin src="./assets/index-BKpgfSzf.js"></script><link rel="stylesheet" href="./assets/index-x.css"></head>'
const WEB_HTML = '<head><script type="module" crossorigin src="./assets/index-C_XIl0Rk.js"></script><link rel="stylesheet" href="./assets/index-x.css"></head>'
const ANDROID = 'android/app/src/main/assets/public'
const IOS = 'ios/App/App/public'
const catalogueHtml = mode => MOBILE_HTML.replace('<head>', `<head><meta name="budboost-catalogue-media" content="${mode}">`)

const tree = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'check-mobile-'))
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  return dir
}
const copy = (prefix, html, { sw = 'const CACHE = "og-1a2b3c"' } = {}) => ({
  [`${prefix}/index.html`]: html,
  [`${prefix}/assets/index-BKpgfSzf.js`]: '',
  [`${prefix}/assets/index-C_XIl0Rk.js`]: '',
  [`${prefix}/assets/index-x.css`]: '',
  [`${prefix}/sw.js`]: sw,
})
const check = files => {
  const dir = tree(files)
  try { return checkMobileBundle(dir).map(p => p.replace(dir + '/', '')) }
  finally { rmSync(dir, { recursive: true, force: true }) }
}

describe('check-mobile-bundle', () => {
  it('passes a mobile build synced into android', () => {
    expect(check({ ...copy('dist', MOBILE_HTML), ...copy('android/app/src/main/assets/public', MOBILE_HTML) })).toEqual([])
  })

  it('fails when the synced index.html is the web build (two builds into one dist/)', () => {
    const problems = check({ ...copy('dist', WEB_HTML), ...copy('android/app/src/main/assets/public', WEB_HTML) })
    expect(problems.some(p => p.startsWith('android/app/src/main/assets/public/index.html is not the mobile build'))).toBe(true)
  })

  it('fails when index.html loads a chunk that is not there', () => {
    const files = copy('dist', MOBILE_HTML)
    delete files['dist/assets/index-BKpgfSzf.js']
    expect(check(files)).toEqual(['dist/index.html loads assets/index-BKpgfSzf.js, which is missing'])
  })

  it('fails on an unstamped service worker', () => {
    expect(check(copy('dist', MOBILE_HTML, { sw: 'const CACHE = "og-__BUILD__"' }))).toEqual(['dist/sw.js is not stamped (__BUILD__ left in it)'])
  })

  it('fails when there is no build at all', () => {
    expect(check({})).toEqual(['dist: no index.html'])
  })
})

describe('exercise tutorials after cap sync', () => {
  it('checks the approved bytes in dist and both native copies and rejects a web index in a native copy', () => {
    const clips = Object.values(tutorials).flatMap(stem => [`${stem}.mp4`, `${stem}.webp`])
    const media = clips.map(file => [file, readFileSync(new URL(`../public/budboost-exercises/${file}`, import.meta.url))])
    const wgerIds = Object.keys(wgerMedia)
    const wgerFiles = ['NOTICE.md', ...wgerIds.flatMap(id => [`${id}.mp4`, `${id}.webp`])]
    const files = ['dist', ANDROID, IOS].flatMap(prefix => [
      ...Object.entries(copy(prefix, catalogueHtml('wger'))),
      ...wgerFiles.map(file => [`${prefix}/budboost-wger/${file}`, '']),
      ...media.map(([file, bytes]) => [`${prefix}/budboost-exercises/${file}`, bytes]),
    ])
    const dir = tree(Object.fromEntries(files))
    try {
      const catalogue = wgerIds.map(id => ({ id }))
      expect(checkMobileMedia(dir, catalogue)).toEqual([])

      const [file, bytes] = media[0]
      const corrupted = Buffer.from(bytes)
      corrupted[corrupted.length - 1] ^= 1
      writeFileSync(join(dir, ANDROID, 'budboost-exercises', file), corrupted)
      writeFileSync(join(dir, IOS, 'budboost-exercises', 'tutorials-v1.json'), JSON.stringify(tutorials))

      const problems = checkMobileMedia(dir, catalogue)
      expect(problems).toHaveLength(2)
      expect(problems).toEqual(expect.arrayContaining([
        expect.stringContaining(`${ANDROID}/budboost-exercises/${file}`),
        expect.stringContaining(`${IOS}/budboost-exercises/tutorials-v1.json`),
      ]))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('allows absent or empty tutorial directories in media-free builds and rejects a leftover clip', () => {
    const dir = tree({ ...copy('dist', catalogueHtml('none')), ...copy(IOS, catalogueHtml('none')) })
    try {
      const media = join(dir, IOS, 'budboost-exercises')
      mkdirSync(media)
      expect(checkMobileMedia(dir, [])).toEqual([])

      writeFileSync(join(media, 'leftover.mp4'), 'stale copy')
      expect(checkMobileMedia(dir, [])).toEqual([expect.stringContaining(`${IOS}/budboost-exercises`)])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
