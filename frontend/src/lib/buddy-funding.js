export const fundingLabels = { individual: 'Conta individual', trainer: 'Plano Personal', group: 'Grupo de amigos' }

export const isFundingSource = source => typeof source === 'string' && Object.hasOwn(fundingLabels, source)
