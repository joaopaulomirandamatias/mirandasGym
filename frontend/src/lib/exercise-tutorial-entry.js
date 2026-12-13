export function validTutorialEntry(id, stem) {
  return /^\d{4,5}$/.test(id) && typeof stem === 'string' &&
    /^\d{4,5}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(stem) && stem.startsWith(`${id}-`)
}
