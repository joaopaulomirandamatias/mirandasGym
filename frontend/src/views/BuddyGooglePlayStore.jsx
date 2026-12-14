import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'
import { api } from '../lib/api.js'
import { googlePlayBridge, loadPlayCatalog, loadPlayProducts, playPurchaseRecovery } from '../lib/google-play-store.js'
import { useStore } from '../store/useStore.js'

export { useGooglePlayStoreAvailable } from '../lib/google-play-store.js'

const CHECK_MS = 25_000
const RETURN_MS = 120_000
const format = new Intl.NumberFormat('pt-BR')
const creditsText = credits => `${format.format(credits)} ${credits === 1 ? 'crédito' : 'créditos'}`
const eligible = config => config?.billing?.googlePlayStorePilot === true
const initial = { loading: true, pending: 0, retry: 0, checking: false }

export default function BuddyGooglePlayStore({ userId }) {
  const config = useStore(state => state.config)
  const accountId = useStore(state => state.user?.id)
  const uid = userId || accountId
  const offered = eligible(config) && !!uid && uid === accountId
  const navigate = useNavigate()
  const [screen, setScreen] = useState(initial)
  const ref = useRef(null)

  useEffect(() => {
    if (!offered) return
    const session = { live: true, pending: 0 }
    ref.current = session
    const active = () => session.live && useStore.getState().user?.id === uid && eligible(useStore.getState().config)
    const change = patch => { if (active()) setScreen(current => ({ ...current, ...patch })) }
    let eventHandle
    let balanceRevision = 0

    async function balance() {
      if (!active()) return
      const revision = ++balanceRevision
      try {
        const data = await api('/api/buddy', { cache: 'no-store' })
        if (revision !== balanceRevision) return
        const individual = data?.fundingOptions?.find(option => option.source === 'individual')
        change({ balance: Number.isSafeInteger(individual?.credits) ? individual.credits : null })
      } catch { /* Retrying the purchase can still work when the separate balance lookup fails. */ }
    }

    function clearLaunch() {
      clearTimeout(session.returnTimer)
      session.launching = false
      change({ launching: false })
    }

    function check() {
      if (!active() || !session.recovery) return
      if (session.checking) { session.checkAgain = true; return }
      change({ checking: true })
      session.checking = true
      void session.recovery.refresh().then(result => {
        if (!result || !active()) return
        // A server notification may deliver and consume a pending purchase between Play queries.
        const pendingCleared = session.pending > 0 && result.pending === 0
        session.pending = result.pending
        session.unfinished = !!(result.pending || result.retry)
        change({ purchaseError: false, pending: result.pending, retry: result.retry,
          ...(result.granted ? { notice: `Recarga confirmada. Sua conta recebeu ${creditsText(result.granted)}.` } : {}),
          ...(result.revoked ? { notice: 'O Google Play cancelou ou estornou a recarga.' } : {}),
          ...(result.rejected ? { error: 'O BudBoost não conseguiu validar uma compra para esta conta.' } : {}) })
        if (result.granted || result.revoked || pendingCleared) void balance()
      }).catch(() => {
        session.unfinished = true
        change({ purchaseError: true })
      }).finally(() => {
        session.checking = false
        change({ checking: false })
        if (session.checkAgain) { session.checkAgain = false; check() }
      })
    }

    async function catalog() {
      if (!active() || session.loading) return
      session.loading = true
      change({ loading: true, error: '', offersUnavailable: false })
      try {
        const bridge = session.bridge || await googlePlayBridge(config)
        if (!active()) return
        if (!bridge) { change({ unsupported: true }); return }
        session.bridge = bridge
        if (navigator.onLine === false) { change({ offline: true }); return }
        const data = await loadPlayCatalog(bridge)
        if (!active()) return
        if (!session.recovery || session.accountId !== data.accountId) {
          session.accountId = data.accountId
          session.recovery = playPurchaseRecovery({ bridge, accountId: data.accountId, productIds: data.productIds, active })
        } else session.recovery.rememberProducts(data.productIds)
        if (!eventHandle) {
          eventHandle = await bridge.addListener('purchasesUpdated', event => {
            if (!active()) return
            clearLaunch()
            if (event?.status === 'cancelled') change({ notice: 'Compra cancelada no Google Play.' })
            if (event?.status === 'unavailable') change({ purchaseError: true })
            check()
            void balance()
          })
          if (!active()) { void eventHandle.remove(); return }
        }
        change({ offers: data.offers, offersUnavailable: !!data.offersUnavailable, unsupported: false })
        check()
        void balance()
      } catch {
        change({ offers: [], error: 'Não foi possível consultar as recargas do Google Play.' })
      } finally {
        session.loading = false
        change({ loading: false })
      }
    }

    session.refresh = () => {
      if (navigator.onLine === false) return
      if (!session.recovery) { void catalog(); return }
      check()
      void balance()
    }
    session.catalog = catalog
    session.launch = async offer => {
      if (!active() || !session.bridge || !session.accountId || session.launching || session.checking || session.unfinished ||
          session.loading || navigator.onLine === false) return
      const attempt = {}
      session.launching = attempt
      change({ launching: 'catalog', notice: '', error: '' })
      let current
      try { current = await loadPlayProducts() }
      catch {
        if (!active() || session.launching !== attempt) return
        clearLaunch()
        change({ offers: [], error: 'Não foi possível confirmar as recargas disponíveis. Atualize as ofertas e tente novamente.' })
        return
      }
      if (!active() || session.launching !== attempt) return
      if (session.checking || session.unfinished || session.loading || navigator.onLine === false) {
        clearLaunch()
        return
      }
      if (current.accountId !== session.accountId || current.creditsByProduct.get(offer.productId) !== offer.credits) {
        clearLaunch()
        await catalog()
        change({ notice: 'A recarga mudou. Confira a oferta atual antes de tentar de novo.' })
        return
      }
      change({ launching: 'purchase' })
      session.returnTimer = setTimeout(() => { clearLaunch(); check(); void balance() }, RETURN_MS)
      try {
        const { productId, priceMicros, currencyCode } = offer
        await session.bridge.launchPurchase({ productId, priceMicros, currencyCode, obfuscatedAccountId: session.accountId })
      } catch (error) {
        if (!active() || session.launching !== attempt) return
        clearLaunch()
        if (error?.code === 'play-cancelled') change({ notice: 'Compra cancelada no Google Play.' })
        else if (error?.code === 'play-already-owned') check()
        else if (error?.code === 'play-offer-changed') {
          await catalog()
          change({ notice: 'O preço ou a disponibilidade mudou. Confira a oferta atual antes de tentar de novo.' })
        } else change({ error: 'Não foi possível abrir o pagamento no Google Play.' })
      }
    }

    const visible = () => { if (document.visibilityState === 'visible') session.refresh() }
    const online = () => {
      change({ offline: false })
      if (session.recovery) session.refresh()
      else void catalog()
    }
    const offline = () => change({ offline: true })
    const timer = setInterval(() => {
      if (session.unfinished && navigator.onLine !== false && document.visibilityState === 'visible') check()
    }, CHECK_MS)
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', visible)
    const disconnected = navigator.onLine === false
    setScreen({ ...initial, offline: disconnected })
    void catalog()
    return () => {
      session.live = false
      ref.current = null
      clearTimeout(session.returnTimer)
      clearInterval(timer)
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', visible)
      void eventHandle?.remove()
    }
  }, [offered, uid])

  const disabled = screen.offline || screen.loading || !!screen.launching || screen.checking || screen.pending > 0 || screen.retry > 0 || screen.purchaseError
  return <div className="narrow">
    <header className="hdr">
      <button type="button" className="iconbtn" data-back="/buddy" aria-label="Voltar para o Buddy" onClick={() => navigate('/buddy')}>
        <Icon name="chevronLeft" />
      </button>
      <h1>Recargas pelo Google Play</h1>
    </header>
    {!offered || screen.unsupported ? <p className="card">Esta recarga de teste está disponível para contas elegíveis no Android instalado pelo Google Play.</p> : <>
      <section className="card" aria-label="Saldo e situação da recarga">
        {Number.isSafeInteger(screen.balance) && <p><strong>{creditsText(screen.balance)}</strong> na sua conta individual</p>}
        <p className="small">Use uma conta licenciada para testes e confira o aviso de compra de teste no Google Play.</p>
        {screen.loading && <p role="status">Consultando recargas…</p>}
        {screen.offline && <p role="status">Sem conexão. A verificação será retomada quando o aparelho voltar a ficar online.</p>}
        {screen.launching === 'catalog' && <p role="status">Conferindo a recarga…</p>}
        {screen.launching === 'purchase' && <p role="status">Aguardando o retorno do Google Play…</p>}
        {screen.checking && <p role="status">Verificando compras…</p>}
        {screen.pending > 0 && <p role="status">O Google Play ainda está confirmando o pagamento. O saldo será atualizado após a confirmação.</p>}
        {screen.retry > 0 && <p role="status">Ainda não foi possível confirmar a entrega. Use “Verificar compras” para recuperar a mesma recarga.</p>}
        {screen.purchaseError && <p role="alert">Não foi possível consultar as compras no Google Play. Confira a conexão e tente novamente.</p>}
        {screen.notice && <p role="status">{screen.notice}</p>}
        {screen.error && <p role="alert">{screen.error}</p>}
        <Button type="button" disabled={screen.offline || screen.loading || screen.checking} onClick={() => ref.current?.refresh()}>Verificar compras</Button>
      </section>
      <section className="card" aria-label="Recargas disponíveis">
        <h2>Recargas disponíveis</h2>
        {screen.offersUnavailable && <p role="alert">Os preços do Google Play estão indisponíveis.</p>}
        {!screen.offline && !screen.loading && !screen.offersUnavailable && !screen.offers?.length && <p>Nenhuma recarga está disponível neste momento.</p>}
        {screen.offers?.map(offer => <div className="row between" key={offer.productId} style={{ flexWrap: 'wrap', gap: 8 }}>
          <div><strong>{offer.title}</strong><p className="small">{creditsText(offer.credits)} · {offer.formattedPrice}</p></div>
          <Button type="button" variant="primary" disabled={disabled} onClick={() => ref.current?.launch(offer)}>Comprar</Button>
        </div>)}
        <Button type="button" variant="plain" disabled={screen.offline || screen.loading || !!screen.launching} onClick={() => ref.current?.catalog()}>Atualizar recargas</Button>
      </section>
    </>}
  </div>
}
