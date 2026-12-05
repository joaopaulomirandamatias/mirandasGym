export function asaasSandboxLink(value) {
  try {
    const url = new URL(value)
    if (url.origin === 'https://sandbox.asaas.com' && !url.username && !url.password) return url.href
  } catch { /* A pending checkout has no link. */ }
  return null
}
