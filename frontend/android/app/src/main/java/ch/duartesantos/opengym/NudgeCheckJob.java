package ch.duartesantos.opengym;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The background check itself (NudgeCheck): asks GET /api/nudge-check about each day whose
 * notifications fire within the next twelve hours and takes back the kinds that the current
 * server policy cancels. Offline, an error, an answer it cannot read: nothing changes.
 * Then it asks for the next run.
 */
public class NudgeCheckJob extends JobService {
    private volatile Thread worker;

    @Override
    public boolean onStartJob(JobParameters params) {
        final Context ctx = getApplicationContext();
        final boolean retry = params.getExtras().getBoolean(NudgeCheck.RETRY);
        worker = new Thread(() -> {
            try { check(ctx, retry); } catch (Exception ignored) { /* nothing changes */ }
            jobFinished(params, false);
        }, "nudge-check");
        worker.start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        Thread t = worker;
        if (t != null) t.interrupt();
        return false;   // the next run is asked for below, or by the next resync in the app
    }

    private static void check(Context ctx, boolean retry) throws Exception {
        NudgeCheck.Plan plan = NudgeCheck.snapshot(ctx);
        if (plan == null) return;
        JSONObject config = plan.config;
        String server = config.optString("server", "");
        String timeZone = config.optString("timeZone", null);
        JSONObject headers = config.optJSONObject("headers");
        long now = System.currentTimeMillis();
        long cutoff = retry ? NudgeCheck.RETRY_CUTOFF : 0;
        Set<String> settled = new HashSet<>();
        Set<Integer> cancelled = new HashSet<>();
        if (!server.isEmpty()) {
            for (JSONObject entry : NudgeCheck.upcoming(config, now + cutoff)) {
                if (Thread.currentThread().isInterrupted()) return;
                if (entry.optLong("at") - now > 12 * 3_600_000L) break;
                JSONObject requested = NudgeCheck.pendingEntry(entry, System.currentTimeMillis() + cutoff, cancelled);
                if (requested == null || requested.optLong("at") - now > 12 * 3_600_000L) continue;
                Map<String, String> query = NudgeCheck.requestItems(requested, timeZone);
                if (query.isEmpty()) continue;
                JSONObject answer = ask(server, query, headers);
                JSONObject stillPending = NudgeCheck.pendingEntry(requested, System.currentTimeMillis(), cancelled);
                List<Integer> ids = NudgeCheck.idsToCancel(stillPending, answer);
                if (!NudgeCheck.cancelIfCurrent(ctx, plan, ids)) return;
                cancelled.addAll(ids);
                if (NudgeCheck.settlesDay(requested, answer)) settled.add(query.get("date"));
            }
        }
        // A legacy day can settle as a whole. Policy entries keep each surviving kind.
        JSONArray left = new JSONArray();
        for (JSONObject entry : NudgeCheck.upcoming(config, System.currentTimeMillis(), cancelled)) {
            if (entry.has("candidates") || !settled.contains(entry.optString("date", ""))) left.put(entry);
        }
        config.put("entries", left);
        NudgeCheck.finishIfCurrent(ctx, plan, config);
    }

    /** The server's answer, or null for anything that is not a 200 with JSON. */
    private static JSONObject ask(String server, Map<String, String> query, JSONObject headers) {
        HttpURLConnection c = null;
        try {
            StringBuilder address = new StringBuilder(server).append("/api/nudge-check");
            String separator = "?";
            for (Map.Entry<String, String> item : query.entrySet()) {
                address.append(separator).append(item.getKey()).append("=").append(URLEncoder.encode(item.getValue(), "UTF-8"));
                separator = "&";
            }
            URL url = new URL(address.toString());
            c = (HttpURLConnection) url.openConnection();
            c.setConnectTimeout(15_000);
            c.setReadTimeout(15_000);
            if (headers != null) {
                for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                    String k = it.next();
                    c.setRequestProperty(k, headers.optString(k));
                }
            }
            if (c.getResponseCode() != 200) return null;
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[1024];
                for (int n; (n = in.read(buf)) > 0 && out.size() < 4096; ) out.write(buf, 0, n);
                return new JSONObject(out.toString(StandardCharsets.UTF_8.name()));
            }
        } catch (Exception e) {
            return null;
        } finally {
            if (c != null) c.disconnect();
        }
    }
}
