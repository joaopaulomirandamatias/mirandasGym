import { APP_NAME } from '../lib/brand.js'

export function BrandMark({ height = 24 }) {
  return <img src={import.meta.env.BASE_URL + 'budboost-mark.png?v=coral'} alt="" width={height} height={height} style={{ flex: 'none' }} />
}

export default function BrandLogo({ size = 34 }) {
  const wordmark = `url("${import.meta.env.BASE_URL}budboost-wordmark.png?v=coral")`
  return (
    <span className="brand-lockup" dir="ltr" style={{ fontSize: size }}>
      <BrandMark height={Math.round(size * 1.35)} />
      <span className="brand-lockup-wordmark" role="img" aria-label={APP_NAME}
        style={{ WebkitMaskImage: wordmark, maskImage: wordmark }} />
    </span>
  )
}
