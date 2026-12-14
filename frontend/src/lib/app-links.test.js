// The BudBoost Android manifest and the legacy website's association are independent of
// the library parser, which still handles links into the original web library.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { libraryLinkFromUrl } from './library-link.js'

const manifest = readFileSync(new URL('../../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8')
const aasa = JSON.parse(readFileSync(new URL('../../../website/.well-known/apple-app-site-association', import.meta.url), 'utf8'))

const viewFilters = [...manifest.matchAll(/<intent-filter\b[^>]*>([\s\S]*?)<\/intent-filter>/g)]
  .map(match => match[1]).filter(filter => filter.includes('android.intent.action.VIEW'))

// AASA components: the first one that matches decides; "*" is any run of characters (slashes
// too), "?" one character.
const globRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
const legacyWebsiteClaims = path => {
  const hit = aasa.applinks.details[0].components.find(c => globRe(c['/']).test(path))
  return !!hit && !hit.exclude
}

const ROUTINE_PAGES = ['/routines/bar-and-floor/', '/routines/ppl-six-days/', '/routines/a/']
const NOT_CLAIMED = ['/routines/', '/routines', '/routines/index.html', '/routines/plans/bar-and-floor.opengym-plan.json',
  '/routines/media/0025.webp', '/routines/assets/routines.css', '/routines/covers/x.jpg', '/routines/index.json',
  '/routines/names.json', '/routines/sitemap.xml', '/routines/bar-and-floor/index.html', '/routines/submit/index.html', '/', '/demo/']

describe('app links', () => {
  it('only associates the BudBoost host with web browsing, and keeps the old custom scheme', () => {
    const hosts = viewFilters.flatMap(filter => [...filter.matchAll(/android:host="([^"]+)"/g)].map(match => match[1]))
    expect([...new Set(hosts)]).toEqual(['budboost.com.br'])
    expect(viewFilters.some(filter => filter.includes('android:scheme="opengym"'))).toBe(true)
    expect(manifest).toMatch(/<action android:name="android\.nfc\.action\.NDEF_DISCOVERED"[\s\S]*?android:host="opengym\.ch" android:pathPrefix="\/nfc"/)
  })

  it('recognizes the original library routine URLs', () => {
    for (const p of ROUTINE_PAGES) {
      expect(legacyWebsiteClaims(p), p).toBe(true)
      expect(libraryLinkFromUrl('https://opengym.ch' + p)?.kind, p).toBe('routine')
    }
  })

  it('the legacy website excludes lists, files and the browser fallback', () => {
    for (const p of NOT_CLAIMED) {
      expect(legacyWebsiteClaims(p), p).toBe(false)
    }
  })

  it('links to the library submission form open the browser URL', () => {
    expect(legacyWebsiteClaims('/routines/submit/')).toBe(false)
    const back = libraryLinkFromUrl('https://opengym.ch/routines/submit/')
    expect(back.kind).toBe('page')
    expect(back.browserUrl).toBe('https://opengym.ch/routines/submit/index.html')
  })

  it('every legacy library fallback goes to a browser URL', () => {
    for (const p of [...ROUTINE_PAGES, ...NOT_CLAIMED, '/routines/submit/', '/routines/a/b/']) {
      const l = libraryLinkFromUrl('https://opengym.ch' + p)
      if (!l) continue
      const back = new URL(l.browserUrl).pathname
      expect(legacyWebsiteClaims(back), back).toBe(false)
    }
  })

  it('the original website still publishes its shared-routine and sticker routes', () => {
    expect(legacyWebsiteClaims('/r')).toBe(true)
    expect(legacyWebsiteClaims('/nfc')).toBe(true)
  })
})
