// Resumos próprios de fontes revisadas. Cada trecho tem o escopo da população estudada
// e uma referência que pode ser exibida sem depender de URLs produzidas pelo modelo.
export const KNOWLEDGE = [
  {
    id: 'oms-atividade-adultos',
    title: 'OMS · Diretrizes de atividade física',
    url: 'https://www.who.int/publications/i/item/9789240015128',
    terms: ['cardio', 'aerobico', 'cardiovascular', 'minutos', 'caminhada', 'corrida', 'sedentarismo', 'atividade fisica', 'condicionamento'],
    summary: 'Para adultos em geral, a OMS recomenda 150 a 300 minutos semanais de atividade aeróbica moderada, ou 75 a 150 minutos vigorosos, ou uma combinação equivalente. Exercícios de fortalecimento dos principais grupos musculares em pelo menos dois dias por semana complementam a atividade aeróbica. A recomendação populacional não é uma meta obrigatória para a primeira semana de quem está começando.'
  },
  {
    id: 'br-atividade-rotina',
    title: 'Ministério da Saúde · Guia de atividade física',
    url: 'https://www.gov.br/saude/pt-br/centrais-de-conteudo/publicacoes/guias-e-manuais/2021/guia-de-atividade-fisica-para-a-populacao-brasileira.pdf/view',
    terms: ['comecar', 'iniciante', 'voltar', 'constancia', 'habito', 'rotina', 'tempo', 'treino curto', 'sem academia', 'em casa'],
    summary: 'A atividade física pode acontecer no lazer, no deslocamento, no trabalho e nas tarefas domésticas. O guia orienta a incluir atividades viáveis na rotina e avançar gradualmente. Caminhar, pedalar, dançar ou fazer exercícios acessíveis em casa são formas de começar de acordo com preferências e possibilidades.'
  },
  {
    id: 'acsm-forca-hipertrofia',
    title: 'ACSM · Treino resistido para adultos saudáveis',
    url: 'https://pubmed.ncbi.nlm.nih.gov/41843416/',
    terms: ['musculacao', 'forca', 'hipertrofia', 'sobrecarga', 'carga', 'pesos', 'volume', 'series', 'repeticoes', 'progressao', 'falha', 'massa muscular', 'descanso', 'recuperacao'],
    summary: 'A revisão do ACSM sustenta o treino resistido progressivo para adultos saudáveis. A busca por força e hipertrofia pode considerar, respectivamente, a carga usada e o volume tolerável ao longo da semana. Treinar até a falha em todas as séries não mostrou benefício consistente. Resultados de grupos em estudos não determinam a dose ideal de uma pessoa.'
  },
  {
    id: 'br-alimentacao',
    title: 'Ministério da Saúde · Guia alimentar',
    url: 'https://www.gov.br/saude/pt-br/assuntos/saude-brasil/publicacoes-para-promocao-a-saude/guia_alimentar_populacao_brasileira_2ed.pdf/view',
    terms: ['nutricao', 'alimentacao', 'alimentos', 'comer', 'refeicao', 'lanche', 'dieta', 'arroz', 'feijao', 'proteina', 'carboidrato', 'pre treino', 'pos treino', 'hidratacao', 'agua'],
    summary: 'O guia recomenda fazer de alimentos in natura ou minimamente processados a base da alimentação, variar as preparações e evitar que ultraprocessados substituam refeições. A água é a bebida de referência. O guia apoia educação alimentar geral e não define quantidades individuais, metas de macros ou doses de suplementos para treino.'
  }
];

const words = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[a-z0-9]+/g) || [];
const indexed = KNOWLEDGE.map(source => ({ source, terms: source.terms.map(words) }));

export function retrieveBuddySources(question) {
  const query = new Set(words(question));
  return indexed
    .map(({ source, terms }) => ({
      source,
      score: terms.reduce((sum, term) => sum + (term.every(token => query.has(token)) ? term.length : 0), 0)
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ source: { id, title, url, summary } }) => ({ id, title, url, summary }));
}
