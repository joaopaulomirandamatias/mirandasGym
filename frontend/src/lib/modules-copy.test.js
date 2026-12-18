import { describe, expect, it } from 'vitest'
import { MODULES, GROUPS, PRESETS } from './modules.js'
import { moduleCopy, groupCopy, presetCopy } from './modules-copy.js'

describe('modules-copy', () => {
  it('matches the English search entries, displaying the build’s app name', () => {
    const m = moduleCopy(), g = groupCopy(), p = presetCopy()
    const budBoost = import.meta.env.VITE_BUDBOOST_BRAND === '1'
    expect(MODULES.find(x => x.id === 'motivation').desc).toBe('Streaks, challenges, badges, recaps and your year in openGym.')
    for (const x of MODULES) {
      const desc = budBoost && x.id === 'motivation' ? 'Streaks, challenges, badges, recaps and your year in BudBoost.' : x.desc
      expect(m[x.id]).toEqual([x.title, desc])
    }
    for (const x of GROUPS) expect(g[x.id]).toBe(x.title)
    for (const x of PRESETS) expect(p[x.id]).toEqual([x.title, x.desc])
    expect(Object.keys(m)).toHaveLength(MODULES.length)
  })
})
