import { afterEach, describe, expect, it } from 'vitest'
import de from '../locales/de.js'
import { brandText } from './brand.js'
import { _setLangState, t } from './i18n-core.js'

const budBoost = import.meta.env.VITE_BUDBOOST_BRAND === '1'
const appName = budBoost ? 'BudBoost' : 'openGym'

describe('product names in translated copy', () => {
  afterEach(() => _setLangState('en', {}, null, null))

  it('keeps the German words attached to the product name after dictionary lookup', () => {
    _setLangState('de', de, null, null)
    expect(t('this isn’t an openGym plan file')).toBe('das ist keine ' + appName + '-Plandatei')
    expect(t('That file isn’t an openGym backup.')).toBe('Diese Datei ist kein ' + appName + '-Backup.')
    expect(t('That address answers, but it isn’t an openGym server. Check the URL.'))
      .toBe('Unter dieser Adresse antwortet etwas, aber kein ' + appName + '-Server. Prüf die URL.')
  })

  it.each(['-Uhren-App', '-serveren', '-säkerhetskopior', '-szerveredről', '-mu', '-এর', 's eigener Datei'])(
    'preserves the ending %s', ending => {
      expect(brandText('openGym' + ending + '.')).toBe(appName + ending + '.')
    })

  it('handles both former names, grammar and multiple occurrences without changing user input', () => {
    expect(t('An openGym server, an openGym backup, MirandasGym-App: {0}', 'openGym-Server'))
      .toBe(budBoost
        ? 'A BudBoost server, a BudBoost backup, BudBoost-App: openGym-Server'
        : 'An openGym server, an openGym backup, MirandasGym-App: openGym-Server')
  })

  it('distinguishes the app from the actual backup folder and its filenames', () => {
    expect(brandText('openGym saves to Documents/openGym and openGym/opengym-backup-2026-11-06.json.'))
      .toBe(appName + ' saves to Documents/openGym and openGym/opengym-backup-2026-11-06.json.')
  })

  it.each([
    'Media licensed for use in openGym only; see NOTICE.md',
    'openGym animation or other licensed stuff',
    'Ich darf das teilen, es ist keine openGym-Animation.',
    'News about it lands in #announcements on the openGym Discord.',
    'Documents\\openGym\\opengym-backup.json',
    'opengym-backups.json openGym-Backup.zip openGym-Server.example.org openGym-APK/README.md',
    'an opengym.ch link, an openGym-Backup.json file',
    'https://opengym.ch/r#1.x https://github.com/DuarteSantos8/openGym',
    'opengym://r#1.x OPENGYM://r#1.x https://example.org/?app=openGym',
    'opengym_plan OPENGYM_SERVER ch.duartesantos.opengym x-opengym-auth opengym-server',
  ])('preserves attribution and technical references in %s', text => {
    expect(brandText(text)).toBe(text)
  })
})
