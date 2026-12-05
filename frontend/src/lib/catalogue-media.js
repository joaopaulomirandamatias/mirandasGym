import wgerMedia from './wger-media.json' with { type: 'json' }

const mediaMode = import.meta.env?.VITE_BUDBOOST_CATALOGUE_MEDIA
export const WGER_MEDIA_ENABLED = mediaMode === 'wger'
export const CATALOGUE_MEDIA_ENABLED = mediaMode !== '0' && !WGER_MEDIA_ENABLED
export const WGER_MEDIA_DIR = 'budboost-wger'
export const WGER_MEDIA_LICENSE = 'https://creativecommons.org/licenses/by-sa/4.0/deed.pt-br'
export const wgerCreditOf = id => WGER_MEDIA_ENABLED && Object.hasOwn(wgerMedia, id) ? wgerMedia[id] : null
