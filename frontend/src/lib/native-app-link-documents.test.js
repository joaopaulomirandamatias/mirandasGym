import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../../web/35-budboost-app-links.sh', import.meta.url))
const retiredFile = fileURLToPath(new URL('../../android/budboost-retired-release-certificate.sha256', import.meta.url))
const androidKey = 'BUDBOOST_ANDROID_APP_LINK_SHA256'
const iosKey = 'BUDBOOST_IOS_APP_LINK_IDENTIFIER'
const appId = 'com.mirandastech.budboost'
const identifier = 'ABCDEFGHIJ.' + appId
const certificate = Array(32).fill('A1').join(':')
const secondCertificate = Array(32).fill('BF').join(':')
const paths = ['/abrir/desafios', '/abrir/rotina', '/nfc']
let directory

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'budboost-app-links-test.')) })
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const pathOf = file => join(directory, '.well-known', file)
const configure = env => execFileSync('sh', [script, directory, retiredFile], {
  env: { ...process.env, [androidKey]: '', [iosKey]: '', ...env }, stdio: 'pipe',
})

describe('BudBoost association documents', () => {
  test('publishes only the configured release identities and exact shared paths', () => {
    configure({ [androidKey]: `${certificate},${secondCertificate.toLowerCase()}`, [iosKey]: identifier })
    expect(JSON.parse(readFileSync(pathOf('assetlinks.json'), 'utf8'))).toEqual([{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: appId, sha256_cert_fingerprints: [certificate, secondCertificate] },
    }])
    expect(JSON.parse(readFileSync(pathOf('apple-app-site-association'), 'utf8'))).toEqual({
      applinks: { details: [{ appIDs: [identifier], components: paths.map(path => ({ '/': path })) }] },
    })
  })

  test('drops stale documents and refuses malformed identities without affecting the other platform', () => {
    configure({ [androidKey]: certificate, [iosKey]: identifier })
    configure({ [androidKey]: `${certificate}\n"unexpected"`, [iosKey]: identifier })
    expect(existsSync(pathOf('assetlinks.json'))).toBe(false)
    expect(existsSync(pathOf('apple-app-site-association'))).toBe(true)
    configure({ [androidKey]: certificate, [iosKey]: `${identifier}.test` })
    expect(existsSync(pathOf('assetlinks.json'))).toBe(true)
    expect(existsSync(pathOf('apple-app-site-association'))).toBe(false)
    configure({})
    expect(existsSync(pathOf('assetlinks.json'))).toBe(false)
  })

  test('the Android certificate retired from distribution cannot verify the domain', () => {
    const retired = readFileSync(retiredFile, 'utf8').trim().match(/../g).join(':')
    configure({ [androidKey]: `${certificate},${retired}`, [iosKey]: identifier })
    expect(existsSync(pathOf('assetlinks.json'))).toBe(false)
    expect(existsSync(pathOf('apple-app-site-association'))).toBe(true)
  })

  test('the native manifests scope verified links to the same BudBoost domain and Android paths', () => {
    const manifest = readFileSync(new URL('../../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8')
    const ios = readFileSync(new URL('../../ios/App/App/App.entitlements', import.meta.url), 'utf8')
    const filters = [...manifest.matchAll(/<intent-filter android:autoVerify="true">([\s\S]*?)<\/intent-filter>/g)]
    expect(filters).toHaveLength(1)
    const targets = [...filters[0][1].matchAll(/<data android:scheme="([^"]+)" android:host="([^"]+)" android:path="([^"]+)" \/>/g)]
    expect(targets.map(target => target.slice(1))).toEqual(paths.map(path => ['https', 'budboost.com.br', path]))
    const domains = ios.match(/<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>([\s\S]*?)<\/array>/)
    expect([...domains[1].matchAll(/<string>([^<]+)<\/string>/g)].map(match => match[1])).toEqual(['applinks:budboost.com.br'])
  })

  test('accepts the BudBoost NFC path in NDEF on existing Android devices and keeps the original filter', () => {
    const manifest = readFileSync(new URL('../../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8')
    const nfc = [...manifest.matchAll(/<intent-filter\b[^>]*>([\s\S]*?)<\/intent-filter>/g)]
      .map(([, filter]) => filter).filter(filter => filter.includes('android.nfc.action.NDEF_DISCOVERED'))
    expect(nfc.some(filter => filter.includes('android:host="opengym.ch"') && filter.includes('android:pathPrefix="/nfc"'))).toBe(true)
    const firstParty = nfc.find(filter => filter.includes('android:host="budboost.com.br"'))
    expect(firstParty).toContain('android:scheme="https"')
    expect(firstParty).toContain('android:path="/nfc"')
    expect(firstParty).not.toContain('android:pathPrefix')
  })
})
