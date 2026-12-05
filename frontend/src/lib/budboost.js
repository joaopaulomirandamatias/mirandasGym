export const BUDBOOST_SERVER = import.meta.env.VITE_MOBILE === '1' && import.meta.env.VITE_BUDBOOST_ACCOUNT === '1'
  ? 'https://budboost.com.br'
  : null
