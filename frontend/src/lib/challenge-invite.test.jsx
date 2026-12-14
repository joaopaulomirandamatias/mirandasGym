// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Link, MemoryRouter, Navigate, Route, Routes, useLocation, useNavigationType } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useChallengeInvite } from './challenge-invite.js'
import { pendingSharedLink, rememberSharedLink } from './shared-link-intent.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const CODE = 'A'.repeat(22)
const SECOND = 'B'.repeat(21) + 'Q'
const URL = '/desafios?convite=' + CODE

function Fixture({ enabled = true, signedIn = false, ready = true, onPreview }) {
  const location = useLocation()
  const navigation = useNavigationType()
  const recovered = useChallengeInvite({ enabled, location, signedIn, ready })
  const route = location.pathname + location.search
  if (!signedIn) return <><p>Autenticação necessária</p><Link to="/cadastro">Criar conta</Link><output>{route}</output></>
  return <>
    <output>{route}</output><p>{navigation}</p>
    <Routes>
      <Route path="/desafios" element={<button type="button" onClick={onPreview}>Consultar o regulamento</button>} />
      <Route path="/home" element={<p>Início</p>} />
      <Route path="/historico" element={<Link to="/">Voltar ao início</Link>} />
      <Route path="*" element={recovered?.waiting ? <p>Aguardando sessão</p>
        : <Navigate to={recovered?.to || '/home'} replace />} />
    </Routes>
  </>
}

describe('retorno a um convite de desafio', () => {
  let host, root
  const render = (entry, props = {}, key = 'tab') => act(async () => {
    root.render(<MemoryRouter key={key} initialEntries={[entry]}><Fixture {...props} /></MemoryRouter>)
  })
  const text = () => host.querySelector('output').textContent

  beforeEach(() => {
    sessionStorage.clear()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    sessionStorage.clear()
  })

  it('preserva o convite ao alternar para cadastro e voltar de um provedor em uma nova montagem', async () => {
    const onPreview = vi.fn()
    await render(URL, { onPreview })
    expect(pendingSharedLink('challenge')).toBe(CODE)
    expect(host.querySelector('button')).toBeNull()
    await act(async () => { host.querySelector('a').click() })
    expect(text()).toBe('/cadastro')
    expect(pendingSharedLink('challenge')).toBe(CODE)

    await render('/', { signedIn: true, ready: false, onPreview }, 'oidc-return')
    expect(text()).toBe('/')
    expect(pendingSharedLink('challenge')).toBe(CODE)
    await render('/', { signedIn: true, onPreview }, 'oidc-return')
    expect(text()).toBe(URL)
    expect(host.textContent).toContain('REPLACE')
    expect(host.querySelector('button').textContent).toBe('Consultar o regulamento')
    expect(onPreview).not.toHaveBeenCalled()
    expect(pendingSharedLink('challenge')).toBeNull()
  })

  it('mantém o endereço para login por senha e troca o convite quando a pessoa abre outro válido', async () => {
    await render(URL)
    await render('/desafios?convite=' + SECOND, {}, 'outro-convite')
    expect(pendingSharedLink('challenge')).toBe(SECOND)
    await render('/desafios?convite=' + SECOND, { signedIn: true }, 'outro-convite')
    expect(text()).toBe('/desafios?convite=' + SECOND)
    expect(host.textContent).toContain('POP')
    expect(pendingSharedLink('challenge')).toBeNull()
  })

  it('não recupera códigos inválidos, duplicados ou uma rota externa', async () => {
    rememberSharedLink('challenge', CODE)
    await render(URL + '&convite=' + SECOND)
    expect(pendingSharedLink('challenge')).toBeNull()
    await render('/desafios?convite=https://example.test/', {}, 'invalid')
    expect(pendingSharedLink('challenge')).toBeNull()
    rememberSharedLink('challenge', '//example.test/')
    await render('/entrar', { signedIn: true }, 'corrupted')
    expect(text()).toBe('/home')
    expect(pendingSharedLink('challenge')).toBeNull()
  })

  it('preserva uma navegação explícita autenticada e não retoma após retornar à entrada', async () => {
    await render(URL)
    await render('/historico', { signedIn: true }, 'explicit-destination')
    expect(text()).toBe('/historico')
    expect(pendingSharedLink('challenge')).toBeNull()
    await act(async () => { host.querySelector('a').click() })
    expect(text()).toBe('/home')
  })

  it('espera uma sessão depois de recusa do provedor e preserva outras categorias de link', async () => {
    rememberSharedLink('routine', 'rotina-ficticia')
    await render('/entrar', { signedIn: true }, 'routine')
    expect(text()).toBe('/home')
    expect(pendingSharedLink('routine')).toBe('rotina-ficticia')
    await render(URL, {}, 'invite')
    await render('/cadastro', {}, 'denied')
    expect(host.textContent).toContain('Autenticação necessária')
    expect(pendingSharedLink('challenge')).toBe(CODE)
    expect(host.querySelector('button')).toBeNull()
  })
})
