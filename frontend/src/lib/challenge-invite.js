import { useEffect } from 'react'
import { clearSharedLink, pendingSharedLink, rememberSharedLink } from './shared-link-intent.js'

const PAGE = '/desafios'
const KIND = 'challenge'
const ENTRY_PAGES = new Set(['/', '/entrar', '/cadastro'])
const validCode = code => typeof code === 'string' && /^[A-Za-z0-9_-]{22}$/.test(code)

function inviteOnRoute(pathname, search) {
  if (pathname !== PAGE) return null
  const codes = new URLSearchParams(search).getAll('convite')
  return codes.length === 1 && validCode(codes[0]) ? codes[0] : null
}

export function useChallengeInvite({ enabled, location: { pathname, search }, signedIn, ready }) {
  useEffect(() => {
    if (!enabled) return
    const pending = pendingSharedLink(KIND)
    const incoming = inviteOnRoute(pathname, search)
    if (!signedIn && pathname === PAGE) {
      if (!incoming) clearSharedLink(KIND)
      else if (pending !== incoming) rememberSharedLink(KIND, incoming)
      return
    }
    // An authenticated destination outside the entry screens takes precedence over the invite.
    if ((pending && !validCode(pending)) || (signedIn && !ENTRY_PAGES.has(pathname))) clearSharedLink(KIND)
  }, [enabled, pathname, search, signedIn])

  if (!enabled || !signedIn || !ENTRY_PAGES.has(pathname)) return null
  const code = pendingSharedLink(KIND)
  return validCode(code)
    ? { to: PAGE + '?' + new URLSearchParams({ convite: code }), waiting: !ready }
    : null
}
