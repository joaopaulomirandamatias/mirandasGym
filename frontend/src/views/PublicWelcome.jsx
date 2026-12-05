import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import BrandLogo from '../components/BrandLogo.jsx'
import Icon from '../components/Icon.jsx'
import './public-welcome.css'

const assets = import.meta.env.BASE_URL + 'budboost-site/'
const androidBuild = 'https://expo.dev/artifacts/eas/BB7oZiqywMecVdKgss-lsgdAAtNVRMDLvn-vXU7JnRk.apk'
const products = [
  { id: 'treino', name: 'Plano de treino', image: 'plano.webp', alt: 'Rotinas e dias da semana na tela Plano do BudBoost', description: 'Monte sua rotina, registre séries e acompanhe a evolução das suas cargas.' },
  { id: 'buddy', name: 'Chat com o Buddy', image: 'chat.webp', alt: 'Tela de conversa com o Buddy', description: 'Tire dúvidas sobre treino, recuperação e alimentação. O chat funciona conforme o plano e o saldo da sua conta.' },
  { id: 'desafios', name: 'Desafios em grupo', image: 'desafios.webp', alt: 'Lista de desafios e check-ins no BudBoost', description: 'Combine uma meta com sua turma e acompanhe os dias de treino com check-ins e classificação.' },
  { id: 'personal', name: 'Painel do Personal', image: 'personal.webp', alt: 'Painel de alunos e modelos de treino do Personal', description: 'Guarde modelos, organize seus alunos e distribua treinos com a autorização de cada pessoa.' },
]

function CreateAccount() {
  return <Link className="site-cta site-cta-primary" to="/cadastro">Criar conta <Icon name="chevronRight" /></Link>
}

const sectionLink = fragment => ({ pathname: '/', hash: '#' + fragment })

export default function PublicWelcome() {
  const { hash } = useLocation()
  const [active, setActive] = useState(0)
  const product = products[active]

  useEffect(() => {
    if (!/^#(recursos|demo|acesso)$/.test(hash)) return
    const section = document.getElementById(hash.slice(1))
    if (!section) return
    section.scrollIntoView()
    section.focus({ preventScroll: true })
  }, [hash])

  return <div className="budboost-site" lang="pt-BR" dir="ltr">
    <header className="site-header site-width">
      <Link to="/" aria-label="BudBoost, página inicial"><BrandLogo size={25} /></Link>
      <nav aria-label="Navegação principal">
        <Link to={sectionLink('recursos')}>Recursos</Link>
        <Link to={sectionLink('demo')}>Demonstração</Link>
      </nav>
      <Link className="site-cta site-cta-outline" to="/entrar">Entrar</Link>
    </header>

    <main>
      <section className="site-hero site-width" aria-labelledby="site-title">
        <div className="site-hero-copy">
          <h1 id="site-title">Seu treino.<br />Seu ritmo.</h1>
          <p>Organize seus treinos, acompanhe sua evolução e divida o desafio com quem treina com você.</p>
          <div className="site-actions">
            <CreateAccount />
            <Link className="site-text-link" to={sectionLink('demo')}><Icon name="play" /> Ver demonstração</Link>
          </div>
        </div>
        <div className="site-stage">
          <div className="site-track" aria-hidden="true" />
          <img className="site-stage-screen" src={assets + 'plano.webp'} alt="Tela do plano semanal no BudBoost" width="440" height="712" fetchPriority="high" />
          <img className="site-stage-buddy" src={import.meta.env.BASE_URL + 'buddy.webp'} alt="Buddy, seu parceiro de treino" width="560" height="560" fetchPriority="high" />
        </div>
      </section>

      <section className="site-features" id="recursos" tabIndex="-1" aria-labelledby="site-features-title">
        <div className="site-width">
          <h2 id="site-features-title">O treino dentro e fora da academia</h2>
          <div className="site-showcase">
            <div className="site-picker" role="group" aria-label="Telas do BudBoost">
              {products.map((item, index) =>
                <button key={item.id} type="button" aria-pressed={active === index} onClick={() => setActive(index)}>
                  <span>{item.name}</span>
                  <Icon name="chevronRight" />
                </button>
              )}
            </div>
            <figure className="site-product" aria-live="polite">
              <img key={product.id} src={assets + product.image} alt={product.alt} width="440" height="712" loading="lazy" decoding="async" />
              <figcaption>
                <h3>{product.name}</h3>
                <p>{product.description}</p>
              </figcaption>
            </figure>
          </div>
        </div>
      </section>

      <section className="site-demo site-width" id="demo" tabIndex="-1" aria-labelledby="site-demo-title">
        <div>
          <h2 id="site-demo-title">Veja o BudBoost em ação</h2>
          <p>Conheça o plano semanal, a conversa com o Buddy, os desafios e o painel do Personal.</p>
          <details>
            <summary>Descrição da demonstração</summary>
            <p>O vídeo passa pelo plano de treinos da semana, mostra onde iniciar uma conversa com o Buddy, abre a lista de desafios e termina no painel de alunos do Personal.</p>
          </details>
        </div>
        <video controls playsInline preload="none" poster={assets + 'demonstracao.webp'} aria-label="Demonstração do BudBoost">
          <source src={assets + 'demonstracao.mp4'} type="video/mp4" />
          <track kind="captions" src={assets + 'demonstracao.vtt'} srcLang="pt-BR" label="Português (Brasil)" default />
        </video>
      </section>

      <section className="site-last site-width" id="acesso" tabIndex="-1" aria-label="Comece a treinar">
        <h2>Pronto para o próximo treino?</h2>
        <div className="site-actions">
          <CreateAccount />
          <Link className="site-cta site-cta-outline" to="/entrar">Entrar</Link>
        </div>
      </section>
    </main>

    <footer className="site-footer site-width">
      <BrandLogo size={19} />
      <a className="site-text-link" href={androidBuild}><Icon name="download" /> Baixar para Android (APK)</a>
    </footer>
  </div>
}
