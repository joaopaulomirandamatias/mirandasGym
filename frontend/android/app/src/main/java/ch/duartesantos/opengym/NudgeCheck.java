package ch.duartesantos.opengym;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.PersistableBundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.capacitorjs.plugins.localnotifications.NotificationStorage;
import com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Collections;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The background check before a missed-day nudge or a workout-day reminder the app scheduled on
 * the phone (frontend lib/nudge-check.js; NudgeCheckPlugin hands it over, NudgeCheckJob runs it).
 * What it keeps: the paired server, the headers a request to it carries (the pairing token among
 * them) and the days something is scheduled for. That goes into the app's private preferences
 * encrypted with a key of the Android Keystore, so the token is no easier to read than in the
 * pairing file it comes from.
 */
final class NudgeCheck {
    static final int JOB_ID = 46_201;
    static final String RETRY = "retry";
    private static final String PREFS = "opengym_nudge_check";
    private static final String KEY_ALIAS = "opengym-nudge-check";
    private static final long MINUTE = 60_000L;
    static final long RETRY_CUTOFF = 2 * MINUTE;
    private static final PlanSync PLANS = new PlanSync();
    private static final Pattern DATE = Pattern.compile("[0-9]{4}-[0-9]{2}-[0-9]{2}");
    private static final Pattern TIME_ZONE = Pattern.compile("[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)*");

    private enum Kind {
        WORKOUT("workout", 1000, 1059),
        NUDGE("nudge", 2000, 2006),
        CHECKIN("checkin", 4000, 4059);

        final String key;
        final int firstId;
        final int lastId;

        Kind(String key, int firstId, int lastId) {
            this.key = key;
            this.firstId = firstId;
            this.lastId = lastId;
        }

        static Kind find(Object value) {
            for (Kind kind : values()) if (kind.key.equals(value)) return kind;
            return null;
        }

        int idOf(Object value) {
            long id = wholeNumber(value);
            return id >= firstId && id <= lastId ? (int) id : -1;
        }

        JSONObject candidate(JSONObject candidates) {
            JSONObject candidate = candidates.optJSONObject(key);
            if (candidate == null || idOf(candidate.opt("id")) < 0) return null;
            long at = wholeNumber(candidate.opt("at"));
            return at >= 1_000_000_000_000L && at <= 9_999_999_999_999L ? candidate : null;
        }
    }

    private NudgeCheck() {}

    static final class Plan {
        final JSONObject config;
        private final long revision;

        Plan(JSONObject config, long revision) {
            this.config = config;
            this.revision = revision;
        }
    }

    /** Foreground replacements and background side effects share this lock. HTTP stays outside it. */
    static final class PlanSync {
        private long revision;

        synchronized Plan snapshot(Supplier<JSONObject> load) {
            JSONObject config = load.get();
            return config == null ? null : new Plan(config, revision);
        }

        synchronized boolean replace(BooleanSupplier write) {
            revision++;
            return write.getAsBoolean();
        }

        synchronized boolean apply(Plan plan, Runnable effect) {
            if (plan.revision != revision || Thread.currentThread().isInterrupted()) return false;
            effect.run();
            return true;
        }
    }

    static Plan snapshot(Context ctx) {
        return PLANS.snapshot(() -> load(ctx));
    }

    static boolean arm(Context ctx, JSONObject config) {
        return replacePlan(ctx, config, false);
    }

    static boolean cancelIfCurrent(Context ctx, Plan plan, List<Integer> ids) {
        return PLANS.apply(plan, () -> {
            if (!ids.isEmpty()) cancelScheduled(ctx, ids);
        });
    }

    static void finishIfCurrent(Context ctx, Plan plan, JSONObject config) {
        PLANS.apply(plan, () -> replacePlan(ctx, config, true));
    }

    private static boolean replacePlan(Context ctx, JSONObject config, boolean retry) {
        return PLANS.replace(() -> save(ctx, config) && schedule(ctx, config, retry));
    }

    // ---------------------------------------------------------------- what is kept

    private static boolean save(Context ctx, JSONObject config) {
        String[] sealed = seal(config.toString());
        if (sealed == null) return false;
        return prefs(ctx).edit().putString("iv", sealed[0]).putString("config", sealed[1]).commit();
    }

    private static JSONObject load(Context ctx) {
        SharedPreferences p = prefs(ctx);
        String plain = open(p.getString("iv", null), p.getString("config", null));
        try {
            return plain == null ? null : new JSONObject(plain);
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * `plain` encrypted with this app's Keystore key, as { iv, sealed } in Base64, or null. Also
     * keeps the gym reminder's copy of the server and its headers (GymReminder.saveServer).
     */
    static String[] seal(String plain) {
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, key());
            byte[] sealed = c.doFinal(plain.getBytes(StandardCharsets.UTF_8));
            return new String[] { Base64.encodeToString(c.getIV(), Base64.NO_WRAP), Base64.encodeToString(sealed, Base64.NO_WRAP) };
        } catch (Exception e) {
            return null;
        }
    }

    /** The other way round; null when either part is missing or does not open. */
    static String open(String iv, String sealed) {
        if (iv == null || sealed == null) return null;
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
            return new String(c.doFinal(Base64.decode(sealed, Base64.NO_WRAP)), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    static boolean clear(Context ctx) {
        return PLANS.replace(() -> {
            boolean cleared = prefs(ctx).edit().clear().commit();
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js != null) js.cancel(JOB_ID);
            return cleared;
        });
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) return ((KeyStore.SecretKeyEntry) ks.getEntry(KEY_ALIAS, null)).getSecretKey();
        KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        gen.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return gen.generateKey();
    }

    // ---------------------------------------------------------------- the days

    /** The days still ahead, soonest first. */
    static List<JSONObject> upcoming(JSONObject config, long now) {
        return upcoming(config, now, Collections.emptySet());
    }

    static List<JSONObject> upcoming(JSONObject config, long now, Set<Integer> cancelled) {
        List<JSONObject> out = new ArrayList<>();
        JSONArray entries = config.optJSONArray("entries");
        if (entries == null) return out;
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = pendingEntry(entries.optJSONObject(i), now, cancelled);
            if (entry != null) out.add(entry);
        }
        Collections.sort(out, (a, b) -> Long.compare(a.optLong("at"), b.optLong("at")));
        return out;
    }

    static JSONObject pendingEntry(JSONObject entry, long now, Set<Integer> cancelled) {
        if (entry == null) return null;
        if (!entry.has("candidates")) return entry.optLong("at") > now ? entry : null;
        JSONObject candidates = entry.optJSONObject("candidates");
        if (candidates == null) return null;

        Map<String, JSONObject> pending = new LinkedHashMap<>();
        long next = Long.MAX_VALUE;
        for (Kind kind : Kind.values()) {
            JSONObject candidate = kind.candidate(candidates);
            if (candidate == null || cancelled.contains(kind.idOf(candidate.opt("id")))) continue;
            long at = wholeNumber(candidate.opt("at"));
            if (at <= now) continue;
            pending.put(kind.key, candidate);
            next = Math.min(next, at);
        }
        if (pending.isEmpty()) return null;

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("date", entry.opt("date"));
        result.put("at", next);
        result.put("candidates", new JSONObject(pending));
        // Keep the legacy arrays aligned with the remaining notices on disk as well.
        result.put("reminder", legacyIds(pending.get(Kind.WORKOUT.key)));
        result.put("nudge", legacyIds(pending.get(Kind.NUDGE.key)));
        return new JSONObject(result);
    }

    private static JSONArray legacyIds(JSONObject candidate) {
        JSONArray ids = new JSONArray();
        if (candidate != null) ids.put(candidate.optInt("id"));
        return ids;
    }

    static Map<String, String> requestItems(JSONObject entry, String timeZone) {
        Object date = entry.opt("date");
        if (!(date instanceof String) || !DATE.matcher((String) date).matches()) return Collections.emptyMap();
        Map<String, String> items = new LinkedHashMap<>();
        items.put("date", (String) date);
        if (!entry.has("candidates")) return items;
        JSONObject candidates = entry.optJSONObject("candidates");
        if (candidates == null || timeZone == null || timeZone.length() > 128 ||
                !TIME_ZONE.matcher(timeZone).matches()) return Collections.emptyMap();

        items.put("timeZone", timeZone);
        for (Kind kind : Kind.values()) {
            JSONObject candidate = kind.candidate(candidates);
            if (candidate != null) items.put(kind.key + "At", Long.toString(wholeNumber(candidate.opt("at"))));
        }
        return items.size() > 2 ? items : Collections.emptyMap();
    }

    private static long wholeNumber(Object value) {
        if (!(value instanceof Number)) return -1;
        if (value instanceof Long || value instanceof Integer) return ((Number) value).longValue();
        try { return new BigDecimal(value.toString()).longValueExact(); }
        catch (NumberFormatException | ArithmeticException e) { return -1; }
    }

    static final class CheckWindow {
        final long latency;
        final long deadline;

        CheckWindow(long latency, long deadline) {
            this.latency = latency;
            this.deadline = deadline;
        }
    }

    /** The first check leads by half an hour. Subsequent checks give the server time to change. */
    static CheckWindow nextCheckWindow(JSONObject config, long now, boolean retry) {
        for (JSONObject entry : upcoming(config, retry ? now + RETRY_CUTOFF : now)) {
            long untilReminder = entry.optLong("at") - now;
            long latest = untilReminder - RETRY_CUTOFF;
            long latency = Math.max(0, untilReminder - 30 * MINUTE);
            if (!retry) return new CheckWindow(latency, Math.max(latency + MINUTE, latest));
            return new CheckWindow(Math.max(latency, Math.min(5 * MINUTE, latest)), latest);
        }
        return null;
    }

    private static boolean schedule(Context ctx, JSONObject config, boolean retry) {
        JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js == null) return false;
        CheckWindow window = nextCheckWindow(config, System.currentTimeMillis(), retry);
        if (window == null) {
            js.cancel(JOB_ID);
            return true;
        }
        JobInfo.Builder job = new JobInfo.Builder(JOB_ID, new ComponentName(ctx, NudgeCheckJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setMinimumLatency(window.latency)
                .setPersisted(true);
        if (retry) {
            PersistableBundle extras = new PersistableBundle();
            extras.putBoolean(RETRY, true);
            job.setExtras(extras);
        }
        // Short deadlines with a network constraint can be rejected on Android 15+. The worker
        // checks the cutoff before the request even if the scheduler starts the job late.
        if (!retry || window.deadline - window.latency >= JobInfo.getMinPeriodMillis()) {
            job.setOverrideDeadline(window.deadline);
        }
        return js.schedule(job.build()) == JobScheduler.RESULT_SUCCESS;
    }

    /**
     * The policy response only cancels the listed kinds. Older servers still answer with the
     * workout and nudge decision for the day.
     */
    static List<Integer> idsToCancel(JSONObject entry, JSONObject answer) {
        List<Integer> out = new ArrayList<>();
        if (!answersDay(entry, answer)) return out;
        JSONObject candidates = entry.optJSONObject("candidates");
        if (entry.has("candidates") && candidates == null) return out;
        if (answer.has("cancel")) {
            if (candidates == null) return out;
            JSONArray cancel = answer.optJSONArray("cancel");
            if (cancel == null || cancel.length() > Kind.values().length) return out;
            Set<Kind> seen = EnumSet.noneOf(Kind.class);
            for (int i = 0; i < cancel.length(); i++) {
                Kind kind = Kind.find(cancel.opt(i));
                if (kind == null || !seen.add(kind)) return Collections.emptyList();
                addCandidate(out, candidates, kind);
            }
            return out;
        }

        boolean done = Boolean.TRUE.equals(answer.opt("done"));
        boolean noNudge = Boolean.FALSE.equals(answer.opt("nudge"));
        if (candidates != null) {
            if (done) addCandidate(out, candidates, Kind.WORKOUT);
            if (done || noNudge) addCandidate(out, candidates, Kind.NUDGE);
        } else {
            if (done) addLegacyIds(out, entry.optJSONArray("reminder"), Kind.WORKOUT);
            if (done || noNudge) addLegacyIds(out, entry.optJSONArray("nudge"), Kind.NUDGE);
        }
        return out;
    }

    static boolean settlesDay(JSONObject entry, JSONObject answer) {
        return answersDay(entry, answer) && !entry.has("candidates") && !answer.has("cancel") &&
                Boolean.TRUE.equals(answer.opt("done"));
    }

    private static boolean answersDay(JSONObject entry, JSONObject answer) {
        if (entry == null || answer == null) return false;
        String date = entry.optString("date", "");
        return !date.isEmpty() && date.equals(answer.opt("date"));
    }

    private static void addCandidate(List<Integer> out, JSONObject candidates, Kind kind) {
        JSONObject candidate = kind.candidate(candidates);
        if (candidate != null) out.add(kind.idOf(candidate.opt("id")));
    }

    private static void addLegacyIds(List<Integer> out, JSONArray ids, Kind kind) {
        if (ids == null) return;
        for (int i = 0; i < ids.length(); i++) {
            int id = kind.idOf(ids.opt(i));
            if (id >= 0) out.add(id);
        }
    }

    /**
     * Takes back notifications @capacitor/local-notifications scheduled: its alarm (the same
     * PendingIntent it set, LocalNotificationManager.cancelTimerForNotification) and its stored
     * record, which a reboot would otherwise schedule again.
     */
    private static void cancelScheduled(Context ctx, List<Integer> ids) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        NotificationStorage storage = new NotificationStorage(ctx);
        for (int id : ids) {
            int flags = PendingIntent.FLAG_NO_CREATE;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(ctx, id, new Intent(ctx, TimedNotificationPublisher.class), flags);
            if (pi != null) {
                if (am != null) am.cancel(pi);
                pi.cancel();
            }
            storage.deleteNotification(String.valueOf(id));
        }
    }
}
