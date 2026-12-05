import { getLang } from '../lib/i18n-core.js'

export default function Buddy({ compact = false }) {
  const subtitle = getLang().startsWith('pt') ? 'Seu parceiro de treino' : 'Your workout partner'
  return (
    <figure className={compact ? 'buddy buddy-compact' : 'buddy'}>
      <img src={import.meta.env.BASE_URL + 'buddy.webp'} alt="" width="560" height="560" decoding="async" />
      <figcaption>
        <strong>Buddy</strong>
        <span>{subtitle}</span>
      </figcaption>
    </figure>
  )
}
