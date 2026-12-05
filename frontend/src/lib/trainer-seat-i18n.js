import { getLang } from './i18n-core.js'

const ptBR = {
  'Personal training seats': 'Vagas de acompanhamento',
  'Occupied seats': 'Vagas ocupadas',
  '{0} in use · {1} held until renewal': '{0} em uso · {1} reservadas até a renovação',
  'Available seats': 'Vagas disponíveis',
  'Plan expired on {0}': 'Plano vencido em {0}',
  'Plan expires on {0}': 'Plano vence em {0}',
  'No expiration': 'Sem vencimento',
  'The personal training plan has no available seats.': 'O plano de acompanhamento está sem vagas disponíveis.',
  'The personal training plan has expired.': 'O plano de acompanhamento venceu.',
}

export function seatT(source, ...args) {
  const text = getLang() === 'pt-BR' ? (ptBR[source] || source) : source
  return text.replace(/\{(\d+)\}/g, (key, index) => index < args.length ? String(args[index]) : key)
}
