import { useEffect } from 'react'
import { Link, useLocation } from 'react-router-dom'
import BrandLogo from '../components/BrandLogo.jsx'
import ClassIndRating from '../components/ClassIndRating.jsx'
import Icon from '../components/Icon.jsx'
import { BUDBOOST_ANDROID_APK as androidBuild } from '../lib/budboost-download.js'
import './public-welcome.css'

const assets = import.meta.env.BASE_URL + 'budboost-site/'
const trainingFeatures = [
  ['calendar', 'Plano de treino', 'Organize a semana e adapte a sessão ao tempo e aos equipamentos disponíveis.'],
  ['chart', 'Registro e progresso', 'Registre séries, repetições e cargas. Acompanhe a meta da semana e o próximo treino na Central.'],
  ['bell', 'Lembretes', 'Escolha os dias dos avisos de treino, incentivo e check-in.'],
  ['sparkles', 'Chat com o Buddy', 'Tire dúvidas sobre treino, recuperação e alimentação geral conforme o plano e os créditos da conta.'],
]
const personalFeatures = [
  ['clipboard', 'Modelos reutilizáveis', 'Crie e guarde rotinas em pastas. Envie uma cópia do treino para cada aluno autorizado.'],
  ['person', 'Alunos e turmas', 'Convide alunos, organize turmas e distribua rotinas para os participantes selecionados.'],
  ['chart', 'Acompanhamento semanal', 'Veja a frequência e identifique quem precisa de acompanhamento, quando o aluno autorizar o compartilhamento.'],
]
const challengeFeatures = [
  ['link', 'Convite privado', 'Crie um desafio com período, fuso horário e regulamento. Convide quem treina com você.'],
  ['camera', 'Check-in com foto', 'Registre o treino do dia, escolha quem pode ver a foto e acompanhe a aprovação.'],
  ['trophy', 'Metas e rankings', 'Defina metas individuais e coletivas. Cada dia aprovado vale um ponto no ranking individual e por equipe.'],
]

function CreateAccount() {
  return <Link className="site-cta site-cta-primary" to="/cadastro">Criar conta <Icon name="chevronRight" /></Link>
}

const sectionLink = fragment => ({ pathname: '/', hash: '#' + fragment })

function FeatureList({ items }) {
  return <ul className="site-feature-list">
    {items.map(([icon, title, description]) => <li key={title}>
      <span aria-hidden="true"><Icon name={icon} /></span>
      <div><strong>{title}</strong><p>{description}</p></div>
    </li>)}
  </ul>
}

function AppScreen({ file, alt }) {
  return <img src={assets + file} alt={alt} width="440" height="712" loading="lazy" decoding="async" />
}

export default function PublicWelcome() {
  const { hash, key } = useLocation()

  useEffect(() => {
    if (!/^#(recursos|para-voce|personal|desafios|demo|acesso)$/.test(hash)) return
    const section = document.getElementById(hash.slice(1))
    if (!section) return
    section.scrollIntoView()
    section.focus({ preventScroll: true })
  }, [hash, key])

  return <div className="budboost-site" lang="pt-BR" dir="ltr">
    <header className="site-header site-width">
      <Link to="/" aria-label="BudBoost, página inicial"><BrandLogo size={25} /></Link>
      <nav aria-label="Navegação principal">
        <Link to={sectionLink('para-voce')}>Para você</Link>
        <Link to={sectionLink('personal')}>Para personal</Link>
        <Link to={sectionLink('desafios')}>Desafios</Link>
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
          <ClassIndRating />
        </div>
        <div className="site-stage">
          <div className="site-track" aria-hidden="true" />
          <img className="site-stage-screen" src={assets + 'plano.webp'} alt="Tela do plano semanal no BudBoost" width="440" height="712" fetchPriority="high" />
          <img className="site-stage-buddy" src={import.meta.env.BASE_URL + 'buddy.webp'} alt="Buddy, seu parceiro de treino" width="560" height="560" fetchPriority="high" />
        </div>
      </section>

      <section className="site-features" id="recursos" tabIndex="-1" aria-labelledby="site-features-title">
        <h2 className="site-width site-features-title" id="site-features-title">O que você pode fazer no BudBoost</h2>

        <section className="site-width site-feature-section" id="para-voce" tabIndex="-1" aria-labelledby="site-training-title">
          <div className="site-feature-copy">
            <h3 id="site-training-title">Para quem treina</h3>
            <FeatureList items={trainingFeatures} />
          </div>
          <div className="site-feature-media site-feature-pair">
            <AppScreen file="plano.webp" alt="Plano semanal com dias de treino e de descanso" />
            <AppScreen file="chat.webp" alt="Conversa com o Buddy sobre como encaixar um treino de 30 minutos" />
          </div>
        </section>

        <section className="site-feature-band" id="personal" tabIndex="-1" aria-labelledby="site-personal-title">
          <div className="site-width site-feature-section site-feature-reversed">
            <div className="site-feature-copy">
              <h3 id="site-personal-title">Para personal trainers</h3>
              <FeatureList items={personalFeatures} />
            </div>
            <div className="site-feature-media site-feature-single">
              <AppScreen file="personal.webp" alt="Painel do personal com lista de alunos e filtros de acompanhamento" />
            </div>
          </div>
        </section>

        <section className="site-width site-feature-section" id="desafios" tabIndex="-1" aria-labelledby="site-challenges-title">
          <div className="site-feature-copy">
            <h3 id="site-challenges-title">Desafios em grupo</h3>
            <FeatureList items={challengeFeatures} />
          </div>
          <div className="site-feature-media site-feature-single site-feature-challenge">
            <AppScreen file="desafios.webp" alt="Tela de desafios privados com entrada por convite e lista de desafios" />
          </div>
        </section>
      </section>

      <section className="site-demo site-width" id="demo" tabIndex="-1" aria-labelledby="site-demo-title">
        <div>
          <h2 id="site-demo-title">Veja o BudBoost em ação</h2>
          <p>Conheça o plano semanal, a conversa com o Buddy, os desafios e o painel do Personal.</p>
          <details>
            <summary>Transcrição da demonstração</summary>
            <p>Planeje seu treino no BudBoost. Converse com o Buddy sobre treino e recuperação. Registre seus treinos e participe de desafios. Personal, organize seus alunos e envie treinos.</p>
          </details>
        </div>
        <video controls playsInline preload="none" poster={assets + 'demonstracao.webp'} aria-label="Demonstração do BudBoost">
          <source src={assets + 'demonstracao-narrada.mp4'} type="video/mp4" />
          <track kind="captions" src={assets + 'demonstracao-narrada.vtt'} srcLang="pt-BR" label="Português (Brasil)" default />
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
      <nav aria-label="Links do BudBoost">
        <a className="site-text-link" href={import.meta.env.BASE_URL + 'privacidade.html'}>Privacidade</a>
        <a className="site-text-link" href={import.meta.env.BASE_URL + 'excluir-conta.html'}>Excluir conta</a>
        <a className="site-text-link" href={androidBuild}><Icon name="download" /> Baixar para Android (APK)</a>
      </nav>
    </footer>
  </div>
}
