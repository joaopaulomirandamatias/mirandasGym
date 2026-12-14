// "Lost access?" on the sign-in screen (#584): what to do when no device signs you in any more.
// In order of how often each one is the answer: a synced passkey, another device that is still
// signed in, a recovery code from the server's admin, and for whoever runs the server, the
// server's own command. "I have a code" opens the same redemption a device link has
// (Passkeys.jsx): a recovery code is redeemed exactly like one. The phone app cannot make a
// passkey for the server, so there the code goes into a browser first and the app is paired again.
import { useUI } from '../store/useUI.js'
import { getLang, t } from '../lib/i18n.js'
import { MOBILE } from '../lib/mobile.js'
import { BUD_BRANDING } from '../lib/brand.js'
import { BUDBOOST_SERVER } from '../lib/budboost.js'
import { webauthnOK } from '../lib/api.js'
import { openDeviceLinkRedeem } from './Passkeys.jsx'
import { openPasswordReset } from './PasswordAuth.jsx'
import Icon from './Icon.jsx'
import { Button } from './ui.jsx'

const RESET_COPY = {
  'pt-BR': {
    hint: 'Se você já tem um código de redefinição, use-o para escolher uma nova senha e entrar.',
    action: 'Usar código de redefinição',
  },
  pt: {
    hint: 'Se já tens um código de reposição, usa-o para escolher uma nova palavra-passe e entrar.',
    action: 'Usar um código de reposição',
  },
  en: {
    hint: 'If you already have a password reset code, use it to choose a new password and sign in.',
    action: 'Use a password reset code',
  },
}

const STEPS = () => [
  ['fingerprint', t('Your passkey may be synced'), t('Passkeys kept in iCloud Keychain, Google Password Manager or a password manager are on your other devices too. Try “Sign in with passkey” there.')],
  ['qr', t('Another device still signed in?'), t('On that one, open Settings → Account → Add another device, then enter its code here with “I have a code”.')],
  ['person', t('Ask your admin'), t('Whoever runs your openGym server can make you a recovery code in the admin dashboard. Enter it with “I have a code”, and this device gets a new passkey.')],
  ['wrench', t('Running the server yourself?'), t('Get a recovery code for any profile, the owner’s too, on the server: docker compose exec api node recover.js "Your name"')],
]

export function LostAccessSheet({ close, password = false }) {
  const budboost = BUD_BRANDING || !!BUDBOOST_SERVER
  const canUsePasskey = budboost && !MOBILE && !BUDBOOST_SERVER && webauthnOK()
  const steps = budboost ? (canUsePasskey ? STEPS().slice(0, 3) : []) : STEPS()
  const resetCopy = RESET_COPY[getLang()] ?? RESET_COPY.en
  return <>
    <h3>{t('Lost access?')}</h3>
    {!budboost && <div className="muted small" style={{ marginBottom: 14, lineHeight: 1.5 }}>{t('No panic: your training is safe on the server. One of these gets you back in.')}</div>}
    {steps.length > 0 && <div style={{ display: 'grid', gap: 14, marginBottom: 18 }}>
      {steps.map(([icon, title, body]) => <div key={title} className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
        <span style={{ color: 'var(--acc-ink)', fontSize: 'var(--fs-title3)', marginTop: 1 }}><Icon name={icon} /></span>
        <div><div style={{ fontWeight: 600, marginBottom: 2 }}>{title}</div><div className="small muted" style={{ lineHeight: 1.45, overflowWrap: 'anywhere' }}>{body}</div></div>
      </div>)}
    </div>}
    {!budboost && MOBILE && <div className="small dim" style={{ marginBottom: 14, lineHeight: 1.45 }}>{t('In this app: enter the code on your openGym site in a browser, then pair the app again from Settings → Account there.')}</div>}
    {budboost && password && <>
      <p className="auth-form-intro">{resetCopy.hint}</p>
      <Button variant="primary" icon="key" onClick={() => { close(); openPasswordReset() }}>{resetCopy.action}</Button>
      <div style={{ height: 8 }} />
    </>}
    {(canUsePasskey || (!budboost && !MOBILE)) && <>
      <Button variant={budboost && password ? 'plain' : 'primary'} icon="qr" onClick={() => { close(); openDeviceLinkRedeem() }}>{t('I have a code')}</Button>
      <div style={{ height: 8 }} />
    </>}
    <Button variant="ghost" className="dim" onClick={close}>{t('Done')}</Button>
  </>
}

export const openLostAccess = ({ password } = {}) => useUI.getState().openSheet(close => <LostAccessSheet close={close} password={password} />)
