import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'
import { api, remoteAuth } from '../lib/api.js'
import { applePurchaseRecovery, appleStoreBridge, appleStoreOffered, loadAppleCatalog, newAppleStoreSession } from '../lib/apple-store.js'
import { BUDBOOST_SERVER } from '../lib/budboost.js'
import { useStore } from '../store/useStore.js'

const CHECK_MS = 30_000
const format = new Intl.NumberFormat('pt-BR')
const creditsText = credits => `${format.format(credits)} ${credits === 1 ? 'crédito' : 'créditos'}`
const initial = { loading: true, offers: [] }
const changedOffer = { offers: [], notice: 'A oferta mudou. Confira as recargas disponíveis.' }

export default function BuddyAppleStore({ userId }) {
  const config = useStore(state => state.config)
  const account = useStore(state => state.user)
  const uid = userId || account?.id
  const offered = appleStoreOffered(config) && !!uid && uid === account?.id
  const navigate = useNavigate()
  const [screen, setScreen] = useState(initial)
  const ref = useRef(null)

  useEffect(() => {
    if (!offered) return
    const auth = remoteAuth()
    if (!BUDBOOST_SERVER || auth?.base !== BUDBOOST_SERVER || !auth.headers.Authorization) {
      setScreen({ ...initial, loading: false, unsupported: true })
      return
    }
    const session = { live: true, needsCheck: true }
    ref.current = session
    const active = () => {
      if (!session.live || useStore.getState().user?.id !== uid || !appleStoreOffered(useStore.getState().config)) return false
      const current = remoteAuth()
      return current?.base === auth.base && current.headers.Authorization === auth.headers.Authorization
    }
    const change = update => { if (active()) setScreen(previous => ({ ...previous, ...update })) }
    const online = () => navigator.onLine !== false
    let event
    let balanceRead = 0

    async function balance() {
      if (!active() || !online()) return
      const reading = ++balanceRead
      try {
        const data = await api('/api/buddy', { cache: 'no-store' })
        if (reading !== balanceRead) return
        const credits = data?.fundingOptions?.find(option => option.source === 'individual')?.credits
        change({ balance: Number.isSafeInteger(credits) ? credits : null })
      } catch { /* The wallet request is separate from verifying the purchase. */ }
    }

    async function check() {
      if (!active() || !online() || !session.recovery || session.loading || session.launching) return
      if (session.checking) { session.checkAgain = true; return }
      session.checking = true
      change({ checking: true })
      try {
        const result = await session.recovery.refresh()
        if (!result || !active()) return
        session.needsCheck = !!(result.retry || result.rejected)
        if (result.granted || result.revoked) {
          session.pending = false
          void balance()
        }
        change({
          pending: session.pending, finishing: session.needsCheck && !result.rejected, rejected: !!result.rejected,
          ...(result.granted ? { notice: 'Recarga confirmada pelo BudBoost. O saldo individual foi atualizado.' } : {}),
          ...(result.revoked ? { notice: 'A App Store cancelou ou estornou a recarga.' } : {}),
        })
      } catch {
        session.needsCheck = true
        change({ finishing: true })
      } finally {
        session.checking = false
        change({ checking: false })
        if (session.reloadCatalog) {
          session.checkAgain = false
          void catalog()
        } else if (session.checkAgain) { session.checkAgain = false; void check() }
      }
    }

    async function catalog() {
      if (!active() || !online() || session.loading) return
      if (session.launching || session.checking) { session.reloadCatalog = true; return }
      session.reloadCatalog = false
      session.loading = true
      session.needsCheck = true
      change({ loading: true, error: '', unsupported: false })
      try {
        const bridge = session.bridge || await appleStoreBridge(config)
        if (!active()) return
        if (!bridge) { change({ unsupported: true }); return }
        session.bridge = bridge
        const me = await api('/api/me', { cache: 'no-store' })
        if (!active()) return
        if (me?.user?.id !== uid) {
          session.recovery = null
          change({ offers: [], error: 'A sessão de compra mudou. Abra as recargas pelo chat do Buddy novamente.' })
          return
        }
        const data = await loadAppleCatalog(bridge)
        if (!active()) return
        const { appAccountToken, productIds, recoveryProductIds, offers, offersUnavailable } = data
        if (session.scope && session.scope.appAccountToken !== appAccountToken) {
          // This view belongs to the account that opened it. A new binding needs a fresh view.
          session.recovery = null
          change({ offers: [], error: 'A sessão de compra mudou. Abra as recargas pelo chat do Buddy novamente.' })
          return
        }
        if (!session.scope) session.scope = { sessionId: newAppleStoreSession(), appAccountToken }
        const ids = JSON.stringify([productIds.slice().sort(), recoveryProductIds.slice().sort()])
        if (!session.recovery || session.ids !== ids) {
          session.recovery = applePurchaseRecovery({ bridge, ...session.scope, productIds, recoveryProductIds, active })
          session.ids = ids
        }
        if (!event) {
          event = await bridge.addListener('transactionsChanged', () => { void check() })
          if (!active()) { void event.remove().catch(() => {}); return }
        }
        session.catalogIncomplete = offersUnavailable
        change({ offers, offersUnavailable, unsupported: false })
        void balance()
      } catch {
        session.catalogIncomplete = true
        change({ offers: [], error: 'Não foi possível consultar as recargas da App Store.' })
      } finally {
        session.loading = false
        change({ loading: false })
      }
      void check()
    }

    session.refresh = () => {
      if (session.loading) return
      // A failed StoreKit product lookup still leaves a scope for unfinished transactions.
      // Recover the offers as well when the connection returns or the user asks to retry.
      if (session.catalogIncomplete || !session.recovery) { void catalog(); return }
      void check()
      void balance()
    }
    session.catalog = catalog
    session.launch = async ({ productId, displayPrice, credits }) => {
      if (!active() || !online() || !session.scope || session.loading || session.checking ||
          session.launching || session.needsCheck || session.pending) return
      session.launching = true
      change({ launching: true, notice: '', error: '' })
      let reload = false
      let confirmingOffer = true
      try {
        // The account may still have recovery access after this offer is removed.
        const current = await api('/api/billing/store/apple/products', { cache: 'no-store' })
        if (!active() || !online()) return
        const products = Array.isArray(current?.products) ? current.products.filter(item => item?.productId === productId) : []
        if (current?.mode !== 'sandbox' || typeof current.appAccountToken !== 'string' ||
            current.appAccountToken.toLowerCase() !== session.scope.appAccountToken || products.length !== 1 || products[0].credits !== credits) {
          reload = true
          change(changedOffer)
        } else {
          confirmingOffer = false
          const { status } = await session.bridge.launchPurchase({ ...session.scope, productId, displayPrice })
          if (!active()) return
          if (status === 'pending') {
            session.pending = true
            change({ pending: true })
          } else if (status === 'cancelled') {
            change({ notice: 'Compra cancelada na App Store.' })
          } else if (status !== 'purchased') throw new Error('Unknown Apple Store checkout result')
        }
      } catch (error) {
        if (confirmingOffer) {
          if (error?.status === 404) {
            session.catalogIncomplete = true
            change({ offers: [] })
          }
          change({ error: 'Não foi possível confirmar a oferta no BudBoost. Tente novamente.' })
        } else {
          reload = error?.code === 'apple-offer-changed'
          change(reload ? changedOffer : { error: 'Não foi possível concluir a etapa de pagamento na App Store.' })
        }
      } finally {
        session.launching = false
        change({ launching: false })
      }
      if (reload || session.reloadCatalog) await catalog()
      else void check()
    }

    const wentOnline = () => { change({ offline: false }); session.refresh() }
    const wentOffline = () => change({ offline: true })
    const becameVisible = () => { if (document.visibilityState === 'visible') session.refresh() }
    window.addEventListener('online', wentOnline)
    window.addEventListener('offline', wentOffline)
    document.addEventListener('visibilitychange', becameVisible)
    const timer = setInterval(() => {
      if ((session.pending || session.needsCheck) && document.visibilityState === 'visible') void check()
    }, CHECK_MS)
    setScreen({ ...initial, offline: !online(), loading: online() })
    void catalog()
    return () => {
      session.live = false
      ref.current = null
      clearInterval(timer)
      window.removeEventListener('online', wentOnline)
      window.removeEventListener('offline', wentOffline)
      document.removeEventListener('visibilitychange', becameVisible)
      if (event) void event.remove().catch(() => {})
      if (session.scope) void session.bridge.closeScope(session.scope).catch(() => {})
    }
  }, [offered, uid, account])

  const busy = screen.offline || screen.loading || screen.launching || screen.checking
  const blocked = busy || screen.pending || screen.finishing || screen.rejected
  return <div className="narrow">
    <header className="hdr">
      <button type="button" className="iconbtn" data-back="/buddy" aria-label="Voltar para o Buddy" onClick={() => navigate('/buddy')}>
        <Icon name="chevronLeft" />
      </button>
      <h1>Recargas pela App Store</h1>
    </header>
    {!offered || screen.unsupported ? <p className="card">As recargas de teste estão disponíveis no app para iPhone no ambiente Sandbox da Apple, em contas convidadas.</p> : <>
      <section className="card" aria-label="Saldo e situação da recarga">
        {Number.isSafeInteger(screen.balance) && <p><strong>{creditsText(screen.balance)}</strong> na sua conta individual</p>}
        <p className="small">Confira se a tela de pagamento da Apple indica uma compra de teste.</p>
        {screen.loading && <p role="status">Consultando recargas…</p>}
        {screen.offline && <p role="status">Sem conexão. Vamos retomar a verificação quando o aparelho voltar a ficar online.</p>}
        {screen.launching && <p role="status">Preparando pagamento…</p>}
        {screen.checking && <p role="status">Verificando compras…</p>}
        {screen.pending && <p role="status">A Apple ainda está confirmando o pagamento. Se você voltar ao Buddy, o pedido ainda pode ser aprovado. Ao reabrir as recargas, vamos verificar se a Apple confirmou.</p>}
        {screen.finishing && <p role="status">Ainda estamos concluindo a entrega. Use “Verificar compras” para retomar a mesma recarga.</p>}
        {screen.rejected && <p role="alert">O BudBoost não conseguiu validar uma recarga. Tente verificar novamente ou procure o suporte.</p>}
        {screen.notice && <p role="status">{screen.notice}</p>}
        {screen.error && <p role="alert">{screen.error}</p>}
        <Button type="button" disabled={busy} onClick={() => ref.current?.refresh()}>Verificar compras</Button>
        {screen.pending && <Button type="button" variant="plain" onClick={() => navigate('/buddy')}>Voltar ao Buddy</Button>}
      </section>
      <section className="card" aria-label="Recargas disponíveis">
        <h2>Recargas disponíveis</h2>
        {screen.offersUnavailable && <p role="status">Algumas ofertas estão indisponíveis na App Store.</p>}
        {!screen.loading && !screen.offline && !screen.offersUnavailable && !screen.error && !screen.offers.length &&
          <p>Nenhuma recarga está disponível neste momento.</p>}
        {screen.offers.map(offer => <div className="row between" key={offer.productId} style={{ flexWrap: 'wrap', gap: 8 }}>
          <div><strong>{offer.title}</strong><p className="small">{creditsText(offer.credits)} · {offer.displayPrice}</p></div>
          <Button type="button" variant="primary" disabled={blocked} onClick={() => ref.current?.launch(offer)}>Comprar</Button>
        </div>)}
        <Button type="button" variant="plain" disabled={busy} onClick={() => ref.current?.catalog()}>Atualizar recargas</Button>
      </section>
    </>}
  </div>
}
