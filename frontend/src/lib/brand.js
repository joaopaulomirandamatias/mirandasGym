export const APP_NAME = 'BudBoost'
export const APP_LANGUAGE = 'pt-BR'
export const BUDBOOST_ORIGIN = 'https://budboost.com.br'
export const BUD_BRANDING = import.meta.env?.VITE_BUDBOOST_BRAND === '1'

// Translate the product name after dictionary lookup. Word boundaries keep filenames, links
// and protocol values intact. Call this before interpolation so user-entered names stay intact.
export function brandText(text) {
  return BUD_BRANDING && typeof text === 'string'
    ? text.replace(/\ban (?:openGym|MirandasGym)\b/gi, 'a ' + APP_NAME)
      .replace(/(^|[^\w./-])(?:openGym|MirandasGym)\b(?![./-][\w/])/gi, '$1' + APP_NAME)
    : text
}
