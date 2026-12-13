package ch.duartesantos.opengym;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class NudgeCheckTest {
    private static final String DAY = "2026-12-12";
    private static final int ID = 1000;
    private static final long MINUTE = 60_000L;
    private static final long NOW = 1_797_043_200_000L;

    private static JSONObject workoutEntry(String date) throws Exception {
        return new JSONObject().put("date", date).put("reminder", new JSONArray().put(ID))
                .put("nudge", new JSONArray().put(2000));
    }

    @Test
    public void completedReplyHasToMatchTheDayBeforeItCanSettleOrCancel() throws Exception {
        JSONObject entry = workoutEntry(DAY);
        JSONObject done = new JSONObject().put("date", DAY).put("done", true);
        JSONObject differentDay = new JSONObject().put("date", "2026-12-11").put("done", true);
        JSONObject moved = new JSONObject().put("date", DAY).put("nudge", false);
        assertEquals(Arrays.asList(ID, 2000), NudgeCheck.idsToCancel(entry, done));
        assertTrue(NudgeCheck.settlesDay(entry, done));
        assertTrue(NudgeCheck.idsToCancel(entry, differentDay).isEmpty());
        assertFalse(NudgeCheck.settlesDay(entry, differentDay));
        assertEquals(Collections.singletonList(2000), NudgeCheck.idsToCancel(entry, moved));
        assertFalse(NudgeCheck.settlesDay(entry, moved));
    }

    @Test
    public void policyReplyCancelsOnlyRequestedKindsAndKeepsCheckinOnLegacyReply() throws Exception {
        JSONObject entry = policyEntry(new JSONObject()
                .put("workout", candidate(ID, NOW + 10 * MINUTE))
                .put("nudge", candidate(2006, NOW + 11 * MINUTE))
                .put("checkin", candidate(4059, NOW + 12 * MINUTE)));
        JSONObject policy = new JSONObject().put("date", DAY).put("done", true).put("nudge", false)
                .put("cancel", new JSONArray().put("checkin"));
        assertEquals(Collections.singletonList(4059), NudgeCheck.idsToCancel(entry, policy));
        assertFalse(NudgeCheck.settlesDay(entry, policy));

        policy.put("cancel", new JSONArray());
        assertTrue(NudgeCheck.idsToCancel(entry, policy).isEmpty());

        JSONObject legacy = new JSONObject().put("date", DAY).put("done", true).put("nudge", false);
        assertEquals(Arrays.asList(ID, 2006), NudgeCheck.idsToCancel(entry, legacy));
        assertFalse(NudgeCheck.settlesDay(entry, legacy));
        List<JSONObject> remaining = NudgeCheck.upcoming(new JSONObject().put("entries", new JSONArray().put(entry)),
                NOW, Set.copyOf(NudgeCheck.idsToCancel(entry, legacy)));
        assertEquals(1, remaining.size());
        assertEquals(1, remaining.get(0).getJSONObject("candidates").length());
        assertEquals(NOW + 12 * MINUTE, remaining.get(0).getLong("at"));
    }

    @Test
    public void malformedCancelListDoesNotFallBackToTheDayDecision() throws Exception {
        JSONObject entry = policyEntry(new JSONObject().put("workout", candidate(ID, NOW + MINUTE)));
        for (Object cancel : Arrays.asList(JSONObject.NULL, "workout", new JSONArray().put("workout").put("workout"),
                new JSONArray().put("workout").put("gym"), new JSONArray().put("workout").put(1))) {
            JSONObject answer = new JSONObject().put("date", DAY).put("done", true).put("cancel", cancel);
            assertTrue(NudgeCheck.idsToCancel(entry, answer).isEmpty());
            assertTrue(NudgeCheck.idsToCancel(workoutEntry(DAY), answer).isEmpty());
            assertFalse(NudgeCheck.settlesDay(workoutEntry(DAY), answer));
        }
        JSONObject otherDay = new JSONObject().put("date", "2026-12-11").put("cancel", new JSONArray().put("workout"));
        assertTrue(NudgeCheck.idsToCancel(entry, otherDay).isEmpty());
    }

    @Test
    public void queryAndQueueKeepOnlyValidFutureCandidates() throws Exception {
        long later = NOW + 10 * MINUTE;
        JSONObject entry = policyEntry(new JSONObject()
                .put("workout", candidate(1059, NOW - MINUTE))
                .put("nudge", candidate(2007, later))
                .put("checkin", candidate(4000, later))
                .put("gym", candidate(3000, later)));
        JSONObject ready = NudgeCheck.pendingEntry(entry, NOW, Collections.emptySet());
        assertEquals(later, ready.getLong("at"));
        assertEquals(1, ready.getJSONObject("candidates").length());
        assertEquals(Map.of("date", DAY, "timeZone", "America/Sao_Paulo", "checkinAt", Long.toString(later)),
                NudgeCheck.requestItems(ready, "America/Sao_Paulo"));
        assertTrue(NudgeCheck.requestItems(ready, "Brazil&date=other").isEmpty());
        assertTrue(NudgeCheck.requestItems(ready, null).isEmpty());
        assertNull(NudgeCheck.pendingEntry(entry, NOW, Collections.singleton(4000)));
        assertEquals(Collections.singletonMap("date", DAY), NudgeCheck.requestItems(workoutEntry(DAY), "UTC"));
    }

    @Test
    public void rejectsCoercedIdsAndTimestampsInCandidates() throws Exception {
        JSONObject entry = policyEntry(new JSONObject()
                .put("workout", candidate("1000", NOW + MINUTE))
                .put("nudge", candidate(2000.5, NOW + MINUTE))
                .put("checkin", candidate(4000, Long.toString(NOW + MINUTE))));
        assertNull(NudgeCheck.pendingEntry(entry, NOW, Collections.emptySet()));
        assertTrue(NudgeCheck.requestItems(entry, "UTC").isEmpty());
        JSONObject answer = new JSONObject().put("date", DAY).put("cancel", new JSONArray().put("checkin"));
        assertTrue(NudgeCheck.idsToCancel(entry, answer).isEmpty());
    }

    @Test
    public void retryCutoffKeepsLaterKindsOnTheSameDay() throws Exception {
        JSONObject entry = policyEntry(new JSONObject()
                .put("workout", candidate(ID, NOW + MINUTE))
                .put("checkin", candidate(4000, NOW + 10 * MINUTE)));
        JSONObject config = new JSONObject().put("entries", new JSONArray().put(entry));
        assertEquals(0, NudgeCheck.nextCheckWindow(config, NOW, false).latency);
        assertEquals(5 * MINUTE, NudgeCheck.nextCheckWindow(config, NOW, true).latency);
        JSONObject retry = NudgeCheck.upcoming(config, NOW + NudgeCheck.RETRY_CUTOFF).get(0);
        assertEquals(Map.of("date", DAY, "timeZone", "UTC", "checkinAt", Long.toString(NOW + 10 * MINUTE)),
                NudgeCheck.requestItems(retry, "UTC"));
    }

    private static JSONObject policyEntry(JSONObject candidates) throws Exception {
        return workoutEntry(DAY).put("at", NOW - MINUTE).put("candidates", candidates);
    }

    private static JSONObject candidate(Object id, Object at) throws Exception {
        return new JSONObject().put("id", id).put("at", at);
    }

    @Test
    public void lateReplyCannotCancelReusedIdOrRestoreAnOlderPlan() throws Exception {
        verifyLateReplyAfterReplacement(false);
        verifyLateReplyAfterReplacement(true);
    }

    private static void verifyLateReplyAfterReplacement(boolean disarm) throws Exception {
        NudgeCheck.PlanSync plans = new NudgeCheck.PlanSync();
        JSONObject old = new JSONObject().put("name", "old");
        JSONObject next = new JSONObject().put("name", "next");
        // The persisted plan contains no revision, as with plans already on a phone.
        JSONObject[] stored = { old };
        Map<Integer, String> pending = new HashMap<>();
        pending.put(ID, "old");
        CountDownLatch waitingForReply = new CountDownLatch(1);
        CountDownLatch replyReceived = new CountDownLatch(1);
        ExecutorService worker = Executors.newSingleThreadExecutor();

        try {
            Future<List<Boolean>> effects = worker.submit(() -> {
                NudgeCheck.Plan snapshot = plans.snapshot(() -> stored[0]);
                waitingForReply.countDown();
                if (!replyReceived.await(5, TimeUnit.SECONDS)) throw new AssertionError("reply timed out");
                JSONObject answer = new JSONObject().put("date", DAY).put("done", true);
                List<Integer> ids = NudgeCheck.idsToCancel(workoutEntry(DAY), answer);
                boolean cancelled = plans.apply(snapshot, () -> ids.forEach(pending::remove));
                boolean restored = plans.apply(snapshot, () -> stored[0] = snapshot.config);
                return Arrays.asList(cancelled, restored);
            });

            assertTrue(waitingForReply.await(5, TimeUnit.SECONDS));
            assertTrue(plans.replace(() -> {
                stored[0] = disarm ? null : next;
                pending.clear();
                if (!disarm) pending.put(ID, "next");
                return true;
            }));
            replyReceived.countDown();
            assertEquals(Arrays.asList(false, false), effects.get(5, TimeUnit.SECONDS));
            if (disarm) {
                assertNull(plans.snapshot(() -> stored[0]));
                assertTrue(pending.isEmpty());
            } else {
                assertEquals(next, plans.snapshot(() -> stored[0]).config);
                assertEquals("next", pending.get(ID));
            }
        } finally {
            worker.shutdownNow();
        }
    }

    @Test
    public void aFailedReplacementStillRevokesTheOldInFlightChecks() {
        NudgeCheck.PlanSync plans = new NudgeCheck.PlanSync();
        NudgeCheck.Plan snapshot = plans.snapshot(JSONObject::new);
        assertTrue(plans.apply(snapshot, () -> {}));
        assertFalse(plans.replace(() -> false));
        assertFalse(plans.apply(snapshot, () -> { throw new AssertionError("obsolete effect"); }));
    }

    @Test
    public void retryInsideTheLeadWindowWaitsWithoutChangingTheFirstCheck() throws Exception {
        long now = 1_000_000L;
        JSONObject config = timedPlan(now, 10);
        NudgeCheck.CheckWindow first = NudgeCheck.nextCheckWindow(config, now, false);
        assertEquals(0, first.latency);
        assertEquals(8 * MINUTE, first.deadline);
        NudgeCheck.CheckWindow retry = NudgeCheck.nextCheckWindow(config, now, true);
        assertEquals(5 * MINUTE, retry.latency);
        assertEquals(8 * MINUTE, retry.deadline);
    }

    @Test
    public void retryAtTheCutoffMovesOnButAnInitialCheckStillRuns() throws Exception {
        long now = 1_000_000L;
        JSONObject close = timedPlan(now, 3);
        NudgeCheck.CheckWindow last = NudgeCheck.nextCheckWindow(close, now, true);
        assertEquals(MINUTE, last.latency);
        assertEquals(MINUTE, last.deadline);
        assertNull(NudgeCheck.nextCheckWindow(timedPlan(now, 2), now, true));
        assertEquals(0, NudgeCheck.nextCheckWindow(timedPlan(now, 2), now, false).latency);

        NudgeCheck.CheckWindow following = NudgeCheck.nextCheckWindow(timedPlan(now, 2, 45), now, true);
        assertEquals(15 * MINUTE, following.latency);
        assertEquals(43 * MINUTE, following.deadline);
    }

    private static JSONObject timedPlan(long now, int... minutes) throws Exception {
        JSONArray entries = new JSONArray();
        for (int delay : minutes) entries.put(new JSONObject().put("at", now + delay * MINUTE));
        return new JSONObject().put("entries", entries);
    }
}
