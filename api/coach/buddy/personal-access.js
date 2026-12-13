export function personalBuddyAccess(billing, org) {
  function ownerCycle(uid) {
    if (!billing.testAccount(uid)) return null;
    const cycle = billing.seatPlan(uid);
    return cycle?.buddyCredits > 0 ? { ...cycle, ownerId: uid } : null;
  }

  function personalMembers(ownerId) {
    if (!org.isFreeTrainer(ownerId)) return [];
    return org.get().grants.filter(grant => !grant.gymId && org.activeTrainerGrant(ownerId, grant) && billing.testAccount(grant.memberId))
      .sort((a, b) => a.created - b.created || b.id.localeCompare(a.id))
      .map(grant => ({ uid: grant.memberId, grantId: grant.id }));
  }

  function memberCycle(uid) {
    // Simulated payments must never give real profiles a funded AI allowance.
    if (!billing.testAccount(uid)) return null;
    const own = ownerCycle(uid);
    if (own) return own;
    for (const trainer of org.privateTrainersOf(uid)) {
      const cycle = ownerCycle(trainer);
      if (!cycle) continue;
      const link = personalMembers(trainer).findLast(member => member.uid === uid);
      if (link) return { ...cycle, grantId: link.grantId };
    }
    return null;
  }

  return { ownerCycle, memberCycle, personalMembers };
}
