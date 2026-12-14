// Keep an account's request bodies in one group until they finish or the account revokes them.
// The group only lives in this process, like the HTTP requests it tracks.
export function trackProgressVerificationRequests() {
  const reading = new Map();
  return {
    begin(uid) {
      const group = reading.get(uid) ?? { count: 0 };
      reading.set(uid, group);
      group.count++;
      return () => {
        const current = reading.get(uid) === group;
        group.count--;
        if (current && group.count === 0) reading.delete(uid);
        return current;
      };
    },
    cancel(uid) { reading.delete(uid); },
  };
}
