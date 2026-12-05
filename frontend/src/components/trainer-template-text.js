import { getLang } from '../lib/i18n-core.js'

const ptBR = {
  'Workout templates': 'Modelos de treino',
  'New template': 'Novo modelo',
  'Save template': 'Salvar modelo',
  'Template name': 'Nome do modelo',
  'Folder (optional)': 'Pasta (opcional)',
  'Without folder': 'Sem pasta',
  'No templates saved yet.': 'Você ainda não salvou modelos.',
  'Choose one of your synced routines to save as a template.': 'Escolha uma das suas rotinas sincronizadas para salvar como modelo.',
  'Start by creating a routine in your Plan tab.': 'Crie uma rotina na aba Plano para começar.',
  'Template preview': 'Prévia do modelo',
  'Each student receives a new copy and chooses their own starting weights.': 'Cada aluno recebe uma nova cópia e escolhe suas cargas iniciais.',
  'Delete template?': 'Excluir modelo?',
  'Copies already assigned to students stay in their plans.': 'As cópias já atribuídas aos alunos ficam nos planos deles.',
  'Template saved': 'Modelo salvo',
  'Template deleted': 'Modelo excluído',
  'This template changed. Review the latest version.': 'O modelo mudou. Revise a versão atual.',
  'This template is unavailable.': 'Modelo indisponível.',
  'Sync this routine before saving it as a template.': 'Sincronize a rotina antes de salvá-la como modelo.',
  'You can save up to 40 templates.': 'Você pode salvar até 40 modelos.',
  'This day already has four routines for at least one student. Choose another day or send without a day.': 'O dia escolhido já tem quatro rotinas para pelo menos um aluno. Escolha outro dia ou envie sem agendar.',
  'Routine or template': 'Rotina ou modelo',
  'Template · {0}': 'Modelo · {0}',
}

export function templateText(source, ...args) {
  const text = getLang() === 'pt-BR' ? ptBR[source] || source : source
  return text.replace(/\{(\d+)\}/g, (key, i) => i < args.length ? String(args[i]) : key)
}
