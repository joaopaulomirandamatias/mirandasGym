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
