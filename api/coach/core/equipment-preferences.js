export const TREADMILL_PROFILE_VERSION = 4

// Older equipment profiles could declare a treadmill in their own kit. Profiles saved after
// adding it to the equipment checklist use that explicit choice, even if an older app later
// saves the profile's accessory version again.
export function hasTreadmillChecklistChoice(profile) {
  return profile?.treadmillExplicit === true || Number(profile?.accV) >= TREADMILL_PROFILE_VERSION
}

export function hasLegacyTreadmill(profile) {
  const version = Number(profile?.accV ?? 0)
  return !hasTreadmillChecklistChoice(profile) && Number.isInteger(version) && version >= 0 &&
    Array.isArray(profile?.kit) && profile.kit.some(name =>
      typeof name === 'string' && /^(esteira|treadmill)$/i.test(name.trim()))
}
