import { getLang } from '../lib/i18n-core.js'

const ptBR = {
  'Classes': 'Turmas',
  'New class': 'Nova turma',
  'Class name': 'Nome da turma',
  'Save class': 'Salvar turma',
  'Edit class': 'Editar turma',
  'Delete class?': 'Excluir turma?',
  'Delete class': 'Excluir turma',
  'Students keep their individual connections and training plans.': 'Os alunos mantêm o vínculo individual e os planos de treino.',
  'You have no classes yet.': 'Você ainda não criou turmas.',
  'Add connected students when you edit the class.': 'Edite a turma para adicionar alunos vinculados.',
  'Connected students': 'Alunos vinculados',
  'Class saved': 'Turma salva',
  'Class deleted': 'Turma excluída',
  'Class changed. Check the updated list before saving.': 'A turma mudou. Confira a lista atualizada antes de salvar.',
  'Choose active students once per class.': 'Escolha um vínculo ativo por aluno na turma.',
  'You can create up to 30 classes.': 'Você pode criar até 30 turmas.',
  'This class is unavailable.': 'Turma indisponível.',
  'Select up to 50 students for each assignment.': 'Selecione até 50 alunos por envio.',
  'Choose a saved template to send to the class.': 'Escolha um modelo salvo para enviar à turma.',
  'Assign template': 'Enviar modelo de treino',
  '{0} workout days · {1} in the previous period': '{0} dias com treino · {1} no período anterior',
  '{0} students': '{0} alunos',
  'No active students in this class.': 'A turma ainda está sem alunos ativos.',
  'Assignment results': 'Resultado do envio',
  'Unavailable student': 'Aluno indisponível',
  'Class connection unavailable': 'Vínculo com a turma indisponível',
  'Day already has four routines': 'O dia já tem quatro rotinas',
  'Could not assign template': 'Falha ao enviar o modelo',
  'Assignment permission required': 'Envio depende da autorização do aluno',
}

export function classText(source, ...args) {
  const text = getLang() === 'pt-BR' ? ptBR[source] || source : source
  return text.replace(/\{(\d+)\}/g, (key, i) => i < args.length ? String(args[i]) : key)
}
