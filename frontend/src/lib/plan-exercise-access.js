import { allExercises, canonicalExId, CATALOGUE, isCustomEx } from './exercises.js'
import { getLang } from './i18n-core.js'

// Current starter-plan exercises plus five cardio options, pinned by canonical ID so a
// future catalogue or template update doesn't silently change what's offered in Grátis.
const BASIC_IDS = new Set([
  // Gym starters: barbell and dumbbell lifts, cable work, dips and leg machines.
  '0025', '0047', '0426', '0334', '0241', '0251', '2330', '0027', '1323',
  '0031', '0313', '0043', '0085', '0739', '0585', '0586', '0605',
  // Bodyweight and hotel starters.
  '0662', '1197', '3381', '2471', '0463', '2921', '0781', '0815', '0726', '0715', '3387',
  // Additional dumbbell starters.
  '1760', '2982', '0293', '0294', '1459', '2960', '4742',
  // Resistance band starters.
  '1004', '0915', '3896', '0997', '4063', '4618', '0909', '0905', '1503', '4143',
  // Walking, treadmill, stationary bike, elliptical and rowing machine.
  '2258', '2259', '2193', '2192', '1161',
])

// Match catalogue objects, so an imported custom exercise cannot borrow an allowed ID.
const BASIC_EXERCISES = new Set(CATALOGUE.filter(exercise => BASIC_IDS.has(exercise.id)))
const expiredAccess = new WeakMap()

export function currentAppAccess(store) {
  const userId = store?.user?.id
  if (typeof userId !== 'string' || !userId) return null
  const server = store?.config?.appAccess
  const access = server?.userId === userId ? server : store?.storedAppAccess
  if (access?.userId !== userId) return null
  if (access.tier !== 'essential' || (Number.isFinite(access.expiresAt) && access.expiresAt > Date.now())) return access
  if (!expiredAccess.has(access)) expiredAccess.set(access, Object.freeze({
    userId, tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: 2, historyDays: 30, expiresAt: null,
  }))
  return expiredAccess.get(access)
}

/** Selection options only. Workouts and historical details keep using the full catalogue. */
export function pickableExercises(state, appAccess) {
  const exercises = allExercises(state)
  return appAccess?.exerciseCatalog === 'basic'
    ? exercises.filter(exercise => BASIC_EXERCISES.has(exercise))
    : exercises
}

/** Look up the exercise a selection would add, resolving a legacy media alias first. */
export function pickableExerciseById(state, appAccess, id) {
  if (typeof id !== 'string' || !id) return null
  const canonical = canonicalExId(id)
  return pickableExercises(state, appAccess).find(exercise => exercise?.id === canonical) || null
}

export function exerciseAllowedInCatalogue(state, access, exercise) {
  return access?.exerciseCatalog !== 'basic' || (!!exercise && !isCustomEx(exercise) && !!pickableExerciseById(state, access, exercise.id))
}

export const exerciseSelectionAllowed = (store, exercise) => exerciseAllowedInCatalogue(store.S, currentAppAccess(store), exercise)

export function basicCatalogueMessage() {
  return getLang().startsWith('pt')
    ? 'Este exercício está disponível no catálogo completo do plano Essencial.'
    : 'This exercise is available in the full catalogue on the Essential plan.'
}
