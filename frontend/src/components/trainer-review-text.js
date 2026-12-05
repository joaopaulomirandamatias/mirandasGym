import { getLang } from '../lib/i18n-core.js'

const ptBR = {
  'Weekly review': 'Revisão semanal',
  'Low frequency': 'Baixa frequência',
  'Unknown frequency': 'Frequência desconhecida',
  'Workout days in the last 7 completed days': 'Dias com treino nos últimos 7 dias concluídos',
  'Workout days in the previous 7 days': 'Dias com treino nos 7 dias anteriores',
  'The alert appears when there are at least two fewer workout days.': 'O alerta aparece quando há pelo menos dois dias de treino a menos.',
  'There is not enough workout history for a comparison.': 'O histórico de treinos é insuficiente para comparar os períodos.',
  'Workout stats require the student’s consent.': 'Os indicadores de treino dependem da autorização do aluno.',
  'Review latest workout': 'Revisar último treino',
  'Review training plan': 'Revisar plano de treino',
}

export const reviewText = source => getLang() === 'pt-BR' ? ptBR[source] || source : source
