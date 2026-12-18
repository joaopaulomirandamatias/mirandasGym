import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { webauthnOK, passkeyLogin, passkeyRegister, passkeyError, bio } from '../lib/api.js'
import { hasData } from '../store/useStore.js'
import { getLang, t, useLang } from '../lib/i18n.js'
import { DEMO, REPO } from '../lib/demo.js'
import { accountRequired, guestAllowed } from '../lib/guest.js'
import { MOBILE } from '../lib/mobile.js'
import { BUDBOOST_SERVER } from '../lib/budboost.js'
import { BUD_BRANDING } from '../lib/brand.js'
import { useState, useRef, useEffect } from 'react'
import BrandLogo from '../components/BrandLogo.jsx'
import Buddy from '../components/Buddy.jsx'
import ClassIndRating from '../components/ClassIndRating.jsx'
import LanguageChip from '../components/LanguageChip.jsx'
import { Button, Segmented } from '../components/ui.jsx'
import { askAddDeviceData } from '../sheets.jsx'
import { AuthField, passwordOn, PasswordRegisterForm, openPasswordSignIn } from '../components/PasswordAuth.jsx'
import { openDeviceLinkRedeem } from '../components/Passkeys.jsx'
import { openLostAccess } from '../components/LostAccess.jsx'
import { oidcOn, oidcOnly, oidcLabel, oidcRegistrationOn, startWebSignIn, startWebRegistration, oidcArrival, clearOidcArrival, oidcErrorText } from '../lib/oidc.js'
import './login.css'

const WELCOME_COPY = {
  'pt-BR': {
    title: 'Entre no BudBoost',
    access: 'Acesse seu plano e seus treinos.',
    story: 'Seu treino, em dia.',
    details: 'Planeje suas sessões e acompanhe sua evolução em um só lugar.',
    newAccount: 'Ainda não tem conta?',
    providerRegistration: label => `Criar conta com ${label}`,
  },
  pt: {
    title: 'Entra no BudBoost',
    access: 'Acede ao teu plano e aos teus treinos.',
    story: 'Mantém o treino em dia.',
    details: 'Planeia as tuas sessões e acompanha a tua evolução num só lugar.',
    newAccount: 'Ainda não tens conta?',
    providerRegistration: label => `Criar conta com ${label}`,
  },
}

function LoginLayout({ children, publicEntry, createAccount }) {
  const copy = WELCOME_COPY[getLang()]
  return <div className="login-page">
    <header className="login-header">
      {publicEntry ? <a href="#/" aria-label="Página inicial do BudBoost"><BrandLogo size={26} /></a> : <BrandLogo size={26} />}
      <LanguageChip />
    </header>
    <div className="login-layout">
      <section className="login-panel" aria-labelledby="login-title">
        <div className="login-title">
          <h1 id="login-title">{createAccount ? t('Create new profile') : copy?.title ?? t('Sign in')}</h1>
          {copy && !createAccount && <p>{copy.access}</p>}
          {BUD_BRANDING && <ClassIndRating />}
        </div>
        {children}
      </section>
      <section className="login-story" aria-label="BudBoost">
        <div className="login-story-copy">
          <h2>{copy?.story ?? t('Your workouts. Your weights. Your profile.')}</h2>
          {copy && <p>{copy.details}</p>}
        </div>
        <Buddy />
      </section>
    </div>
  </div>
}

function RegisterSheet({ close, embedded = false }) {
  const { setUser, pushState, pullState, loadConfig } = useStore()
  const config = useStore(s => s.config)
  const waitForConfig = accountRequired(MOBILE, DEMO)
  const [checkingConfig, setCheckingConfig] = useState(() => waitForConfig && !config)
  const [configAttempt, setConfigAttempt] = useState(0)
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const inviteOnly = !!config?.invite_only
  // A password is offered only where the instance allows it (#118), and is the only choice in a
  // browser that cannot make a passkey. Where both work, the passkey stays the first one.
  const pwOn = !!BUDBOOST_SERVER || passwordOn(config)
  const passkey = !BUDBOOST_SERVER && webauthnOK()
  const [how, setHow] = useState(passkey ? 'passkey' : 'password')
  const ref = useRef(null)
  useEffect(() => { setTimeout(() => ref.current?.focus(), 250) }, [])
  // On the BudBoost app, the welcome screen and this sheet can share an in-flight config request.
  useEffect(() => {
    let open = true
    void loadConfig().then(() => { if (open && waitForConfig) setCheckingConfig(false) })
    return () => { open = false }
  }, [loadConfig, configAttempt, waitForConfig])
  const go = async () => {
    const n = name.trim()
    if (!n) { useUI.getState().toast(t('Enter a name')); return }
    if (inviteOnly && !code.trim()) { useUI.getState().toast(t('An invite code is required')); return }
    try {
      const u = await passkeyRegister(n, code.trim())
      setUser(u); close()
      if (hasData(useStore.getState().S)) { await pushState(); useUI.getState().toast(t('Profile created, and this device’s data moved into it')) }
      else { await pullState(); useUI.getState().toast(t('Welcome, {0}', u.name)) }
    } catch (e) { if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') useUI.getState().toast(passkeyError(e, t('Registration failed'))) }
  }
  const choose = pwOn && passkey && <div className="auth-form-method">
    <Segmented options={[{ value: 'passkey', label: t('Passkey'), icon: 'fingerprint' }, { value: 'password', label: t('Password'), icon: 'key' }]}
      value={how} onChange={setHow} />
  </div>
  if (waitForConfig && !config) return <>
    {!embedded && <h3>{t('Create your profile')}</h3>}
    <p className="auth-form-intro" role="status">{checkingConfig ? t('Loading…') : t('Could not connect')}</p>
    {!checkingConfig && <Button onClick={() => {
      setCheckingConfig(true)
      setConfigAttempt(attempt => attempt + 1)
    }}>{t('Try again')}</Button>}
  </>
  if (pwOn && how === 'password') return <>
    {!embedded && <h3>{t('Create your profile')}</h3>}
    {choose}
    <p className="auth-form-intro">{t('Pick a name and a password. You sign in with both.')}</p>
    <PasswordRegisterForm close={close} inviteOnly={inviteOnly} name={name} setName={setName} code={code} setCode={setCode} />
  </>
  return <>
    {!embedded && <h3>{t('Create your profile')}</h3>}
    {choose}
    <p className="auth-form-intro">{t('Pick a name, then confirm with {0}. The passkey lives on your device, so no password needed.', bio())}</p>
    <form className="auth-form" onSubmit={event => { event.preventDefault(); void go() }}>
      <AuthField label={t('Your name')}>
        <input ref={ref} className="input" placeholder={t('Your name')} maxLength={40} value={name} onChange={e => setName(e.target.value)} />
      </AuthField>
      {inviteOnly && <AuthField label={t('Invite code')} hint={t('This app is invite-only. Enter the code you were given.')}>
        <input className="input" placeholder={t('Invite code')} maxLength={40} value={code}
          onChange={e => setCode(e.target.value.toUpperCase())} style={{ letterSpacing: '.14em', fontWeight: 600, textAlign: 'center' }} />
      </AuthField>}
      <Button type="submit" variant="primary">{t('Create passkey')}</Button>
    </form>
  </>
}

export default function Login({ publicEntry = false, createAccount = false, providerRegistrationLink = false }) {
  useLang()
  const { setUser, adoptProfile, setGuest, loadConfig } = useStore()
  const config = useStore(s => s.config)
  const required = accountRequired(MOBILE, DEMO)
  const canGuest = !required && guestAllowed(config)
  const [retrying, setRetrying] = useState(false)
  const retryConfig = async () => {
    setRetrying(true)
    try { await loadConfig() } finally { setRetrying(false) }
  }
  const pwOn = passwordOn(config)
  const register = () => useUI.getState().openSheet(close => <RegisterSheet close={close} />)
  // Sign in with the identity provider (OIDC): first where the server offers it, the only button
  // with OIDC_ONLY, where passkeys are left for admins one tap further down.
  const sso = oidcOn(config)
  const ssoOnly = oidcOnly(config)
  const ssoRegistration = oidcRegistrationOn(config)
  const label = oidcLabel(config)
  const [ssoBack] = useState(() => oidcArrival()?.error || null)
  const [leaving, setLeaving] = useState(false)
  const [adminWay, setAdminWay] = useState(false)
  useEffect(() => { if (ssoBack) clearOidcArrival() }, [ssoBack])
  // Back from the provider with the browser's back button: the page comes out of the cache as it
  // was left, so the button wakes up again.
  useEffect(() => { const f = () => setLeaving(false); window.addEventListener('pageshow', f); return () => window.removeEventListener('pageshow', f) }, [])
  const ssoGo = () => { setLeaving(true); startWebSignIn() }
  const ssoButton = sso &&
    <Button variant="primary" icon="shield" onClick={ssoGo} disabled={leaving} aria-busy={leaving || undefined}>
      {leaving ? t('Off to {0}…', label) : t('Sign in with {0}', label)}
    </Button>
  const ssoNote = ssoBack && ssoBack !== 'cancelled' && <p className="login-notice login-error" role="alert">{oidcErrorText(ssoBack, label)}</p>
  const signIn = async () => {
    try { const u = await passkeyLogin(); setUser(u, { adopt: true }); await adoptProfile(askAddDeviceData); useUI.getState().toast(t('Welcome back, {0}', u.name)) }
    catch (e) { if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') useUI.getState().toast(passkeyError(e, t('Sign-in failed'))) }
  }
  const head = <>
    {/* #1037: the language before anything else, in the corner where it stays out of the way. */}
    <LanguageChip />
    <h1 style={{ margin: '0 0 10px', display: 'flex', justifyContent: 'center' }}><BrandLogo size={36} /></h1>
  </>
  const wrap = { display: 'flex', flexDirection: 'column', justifyContent: 'center', paddingTop: 56, minHeight: '78vh', textAlign: 'center' }

  if (BUDBOOST_SERVER) return (
    <div className="narrow" style={wrap}>
      {head}
      <Buddy />
      <Button variant="primary" icon="key" onClick={() => openPasswordSignIn()}>{t('Sign in')}</Button>
      <div style={{ height: 10 }} />
      <Button icon="plusCircle" onClick={register}>{t('Create new profile')}</Button>
      <div className="login-help">
        <Button variant="ghost" onClick={() => openLostAccess({ password: true })}>{t('Lost access?')}</Button>
      </div>
    </div>
  )

  // Demo build: no backend to sign in against — the only way in is the local guest profile.
  if (DEMO) return (
    <div className="narrow" style={wrap}>
      {head}
      <div className="muted" style={{ marginBottom: 30 }}>{t('Live demo. Everything stays in this browser.')}</div>
      <Button variant="primary" icon="play" onClick={() => setGuest(true)}>{t('Start the demo')}</Button>
      <div className="card small muted" style={{ textAlign: 'start', marginTop: 16 }}>
        {t('This demo runs entirely in your browser on example data. Nothing is sent anywhere. Passkey sign-in and sync across your devices come with the openGym server, which you get by self-hosting it.')}
      </div>
      <div className="dim small" style={{ marginTop: 22, lineHeight: 1.6 }}>
        <a href={REPO} target="_blank" rel="noopener">{t('Self-host it in a minute →')}</a>
      </div>
    </div>
  )

  const passkeys = webauthnOK()
  const canRegister = passkeys || pwOn
  const localRegistration = canRegister && !ssoOnly
  const guest = canGuest && <Button variant="ghost" onClick={() => setGuest(true)}>{t('Continue without account')}</Button>
  const copy = WELCOME_COPY[getLang()]
  const registrationLink = providerRegistrationLink && ssoRegistration &&
    <a href="#/cadastro" className="btn ghost">{t('Create new profile')}</a>

  if (createAccount && (localRegistration || ssoRegistration)) return (
    <LoginLayout publicEntry={publicEntry} createAccount>
      {ssoNote}
      {ssoRegistration && <div className="login-actions" style={localRegistration ? { marginBlockEnd: 20 } : undefined}>
        <Button variant="primary" icon="shield" onClick={() => { setLeaving(true); startWebRegistration() }}
          disabled={leaving} aria-busy={leaving || undefined}>
          {leaving ? t('Off to {0}…', label) : copy?.providerRegistration?.(label) ?? t('Create an account with {0}', label)}
        </Button>
      </div>}
      {localRegistration && <RegisterSheet embedded close={() => {}} />}
      <p className="login-hint"><a href="#/entrar">{t('Sign in')}</a></p>
    </LoginLayout>
  )

  if (ssoOnly) return (
    <LoginLayout publicEntry={publicEntry}>
      {ssoNote}
      <div className="login-actions">{ssoButton}</div>
      {registrationLink ? <div className="login-create">
        {copy?.newAccount && <span>{copy.newAccount}</span>}
        {registrationLink}
      </div> : <p className="login-hint">{t('This server signs everyone in with {0}. New here? Signing in makes your profile.', label)}</p>}
      <div className="login-help">
        {guest}
        {/* An admin's passkey still works if the provider is down. */}
        {passkeys && (adminWay
          ? <Button variant="ghost" icon="fingerprint" onClick={signIn}>{t('Sign in with passkey')}</Button>
          : <Button variant="ghost" onClick={() => setAdminWay(true)}>{t('Admin? Use your passkey')}</Button>)}
      </div>
    </LoginLayout>
  )

  return (
    <LoginLayout publicEntry={publicEntry}>
      {ssoNote}
      {!passkeys && pwOn && <p className="login-notice">{t("This browser doesn't support passkeys. Sign in with your name and password instead.")}</p>}
      {required && !config && <div className="login-notice">
        <p role="status" style={{ margin: '0 0 10px' }}>{retrying ? t('Loading…') : t('Could not connect')}</p>
        <Button disabled={retrying} aria-busy={retrying || undefined} onClick={retryConfig}>{t('Try again')}</Button>
      </div>}
      {!canRegister && !sso && (!required || config) && <p className="login-notice">{canGuest
        ? t("This browser doesn't do passkeys, but you can still use openGym locally on this device.")
        : t("This browser doesn't support passkeys, and this instance requires an account. Try a browser or device with passkey support.")}</p>}
      {(sso || canRegister) && <div className="login-actions">
        {ssoButton}
        {passkeys && <Button variant={sso ? 'plain' : 'primary'} icon="fingerprint" onClick={signIn}>{t('Sign in with passkey')}</Button>}
        {pwOn && <Button variant={sso || passkeys ? 'plain' : 'primary'} icon="key" onClick={() => openPasswordSignIn()}>{t('Sign in with password')}</Button>}
      </div>}
      {(canRegister || registrationLink) && <div className="login-create">
        {copy?.newAccount && <span>{copy.newAccount}</span>}
        {registrationLink || <Button variant="ghost" icon="plusCircle" onClick={register}>{t('Create new profile')}</Button>}
      </div>}
      {(canRegister || canGuest) && <div className="login-help">
        {passkeys && <Button variant="ghost" icon="qr" onClick={openDeviceLinkRedeem}>{t('Use a code from your other device')}</Button>}
        {canRegister && <Button variant="ghost" onClick={() => openLostAccess({ password: pwOn })}>{t('Lost access?')}</Button>}
        {guest}
      </div>}
      {passkeys && <p className="login-hint">{pwOn
        ? t('Passkeys use {0}. A password works too, where passkeys do not.', bio())
        : t('Passkeys use {0}. No passwords to remember.', bio())}</p>}
    </LoginLayout>
  )
}
