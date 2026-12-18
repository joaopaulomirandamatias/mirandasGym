export const APP_NAME = 'BudBoost'
export const APP_LANGUAGE = 'pt-BR'
export const BUDBOOST_ORIGIN = 'https://budboost.com.br'
export const BUD_BRANDING = import.meta.env?.VITE_BUDBOOST_BRAND === '1'

// These names refer to upstream media or community channels, not to the installed app.
const UPSTREAM_REFERENCE = /Media licensed for use in openGym only|openGyms?[ -](?:animation|animáció|Discord)/i

// Accept compounds such as openGym-Server and openGym-Uhren-App, but keep paths, file
// extensions, URL components and identifiers intact. Match the article in the same pass
// so “an opengym.ch link” gets the same protection as “opengym.ch”.
const PRODUCT_WORD = /(^|[^\w./\\@#?=+%-])(?:(a)n )?(openGym|MirandasGym)(s|-[\p{L}\p{M}]+(?:-[\p{L}\p{M}]+)*)?(?![\w/\\@+-]|[.:][\w/])/giu

// Called after dictionary lookup and before interpolation so user-entered names stay intact.
export function brandText(text) {
  if (!BUD_BRANDING || typeof text !== 'string' || UPSTREAM_REFERENCE.test(text)) return text
  return text.replace(PRODUCT_WORD, (match, prefix, article, name, ending = '') => {
    // Translated compounds retain the product’s case. Lowercase slugs are technical names.
    if (ending && name !== 'openGym' && name !== 'MirandasGym') return match
    return prefix + (article ? article + ' ' : '') + APP_NAME + ending
  })
}
