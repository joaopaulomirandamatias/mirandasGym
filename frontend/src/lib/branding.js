export const APP_NAME = 'BudBoost'
export const SOURCE_REPO = 'joaopaulomirandamatias/mirandasGym'
export const SOURCE_URL = `https://github.com/${SOURCE_REPO}`

// Keep the inherited translation keys and paths such as Documents/openGym.
export const appNameIn = text => text
  .replace(/\ban openGym/g, 'a ' + APP_NAME)
  .replace(/(^|[^/])openGym/g, '$1' + APP_NAME)

export const releaseRepo = (env = import.meta.env || {}) => env.VITE_UPDATE_REPO || SOURCE_REPO
