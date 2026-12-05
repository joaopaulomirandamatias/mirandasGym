export function personalBuddyAccess(billing, org) {
  function ownerCycle(uid) {
    const cycle = billing.seatPlan(uid);
    return cycle?.buddyCredits > 0 ? { ...cycle, ownerId: uid } : null;
  }

  function memberCycle(uid) {
    // Simulated payments must never give real profiles a funded AI allowance.
    if (!billing.testAccount(uid)) return null;
    const own = ownerCycle(uid);
    if (own) return own;
    for (const trainer of org.privateTrainersOf(uid)) {
      const cycle = ownerCycle(trainer);
      if (cycle) return cycle;
    }
    return null;
  }

  return { ownerCycle, memberCycle };
}
