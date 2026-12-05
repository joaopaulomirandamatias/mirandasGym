import { getLang } from './i18n-core.js'
import { appNameIn } from './branding.js'
import it from '../admin-locales/it.js'

export function adminT(source, ...args) {
  let value = getLang() === 'it' ? (it[source] || source) : source
  if (source.includes('openGym')) value = appNameIn(value)
  for (let i = 0; i < args.length; i++) value = value.replaceAll('{' + i + '}', () => String(args[i]))
  return value
}
