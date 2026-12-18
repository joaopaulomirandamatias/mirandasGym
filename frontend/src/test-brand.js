// Test expectations come from the build flag, independently of the UI's translation helpers.
export const expectedAppName = import.meta.env.VITE_BUDBOOST_BRAND === '1' ? 'BudBoost' : 'openGym'
