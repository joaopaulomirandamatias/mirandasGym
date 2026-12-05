export const effortLabels = ['Muito leve', 'Leve', 'Moderado', 'Intenso', 'Muito intenso']

export function effortLabel(score) {
  return Number.isInteger(score) ? effortLabels[score - 1] : undefined
}
