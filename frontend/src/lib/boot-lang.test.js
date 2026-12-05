import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { RTL_LANGS } from './i18n-core.js'

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8')
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]

function firstPaint(state, language) {
  const documentElement = { lang: 'en', dir: 'ltr' }
  runInNewContext(script, {
    localStorage: { getItem: key => key === 'gym_state_v1' ? JSON.stringify(state) : null },
    navigator: { language },
    document: { documentElement },
    window: { addEventListener() {} },
    setTimeout() {},
  })
  return documentElement
}

describe('direction before the app loads', () => {
  it.each([...RTL_LANGS])('%s is RTL for a saved profile', lang => {
    expect(firstPaint({ lang }, 'en-US')).toEqual({ lang, dir: 'rtl' })
  })

  it('keeps an explicit English choice on a Persian browser', () => {
    expect(firstPaint({ lang: 'en' }, 'fa-IR')).toEqual({ lang: 'en', dir: 'ltr' })
  })

  it('starts in Brazilian Portuguese on a fresh device', () => {
    expect(firstPaint({}, 'de-DE')).toEqual({ lang: 'pt-BR', dir: 'ltr' })
    expect(firstPaint({ lang: 'en', langAuto: true }, 'fa-IR')).toEqual({ lang: 'pt-BR', dir: 'ltr' })
  })
})
