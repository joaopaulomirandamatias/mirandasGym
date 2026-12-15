import './classind-rating.css'

const seal = import.meta.env.BASE_URL + 'classind-14.png'

export default function ClassIndRating() {
  return <div className="classind-rating" role="group" aria-label="Classificação indicativa" lang="pt-BR">
    <img src={seal} alt="" width="36" height="36" />
    <div>
      <strong>Não recomendado para menores de 14 anos</strong>
      <span>Usuários Interagem · Compras no Aplicativo</span>
    </div>
  </div>
}
