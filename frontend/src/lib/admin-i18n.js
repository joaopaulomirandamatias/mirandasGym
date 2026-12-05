import { getLang } from './i18n-core.js'
import { brandText } from './brand.js'
import it from '../admin-locales/it.js'
import ptBR from '../admin-locales/pt-BR.js'

export function adminT(source, ...args) {
  const lang = getLang()
  const pack = lang === 'it' ? it : lang === 'pt-BR' ? ptBR : null
  let value = brandText(pack?.[source] || source)
  for (let i = 0; i < args.length; i++) value = value.replaceAll('{' + i + '}', () => String(args[i]))
  return value
}
