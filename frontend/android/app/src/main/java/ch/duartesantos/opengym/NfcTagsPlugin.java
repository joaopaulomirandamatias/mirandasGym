package ch.duartesantos.opengym;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.nfc.FormatException;
import android.nfc.NdefMessage;
import android.nfc.NdefRecord;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.nfc.tech.Ndef;
import android.nfc.tech.NdefFormatable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.Arrays;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.stream.Stream;

/**
 * BudBoost's NFC stickers. Tag intents and App Links report `open`, including cold starts.
 * Explicit read and write share the adapter's reader mode while the app's sheet is open.
 * Android leaves the sheet and its messages to JavaScript. This plugin only reads an NDEF URI
 * cached by Android at discovery, without asking for a tag identifier or card credentials.
 */
@CapacitorPlugin(name = "NfcTags")
public class NfcTagsPlugin extends Plugin {
    private static final int MAX_URL_LENGTH = 512;
    private static final int READER_FLAGS = NfcAdapter.FLAG_READER_NFC_A | NfcAdapter.FLAG_READER_NFC_B
            | NfcAdapter.FLAG_READER_NFC_F | NfcAdapter.FLAG_READER_NFC_V | NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS;
    private volatile ReaderSession pending;

    private static final class ReaderSession {
        final Activity activity;
        final NfcAdapter adapter;
        final PluginCall call;
        final AtomicBoolean foundTag = new AtomicBoolean();

        ReaderSession(Activity activity, NfcAdapter adapter, PluginCall call) {
            this.activity = activity;
            this.adapter = adapter;
            this.call = call;
        }
    }

    private interface ReaderAction {
        void onTag(ReaderSession session, Tag tag);
    }

    @Override
    public void load() {
        Activity a = getActivity();
        if (a != null) passOn(a.getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        passOn(intent);
    }

    /** Validate the NFC destination here. JS decides whether that link's action is valid. */
    static boolean isOurLink(String url) {
        if (url == null || url.length() > MAX_URL_LENGTH) return false;
        try {
            URI uri = new URI(url);
            if (uri.getScheme() == null || uri.getHost() == null || uri.getRawUserInfo() != null) return false;
            String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            String path = uri.getRawPath();
            int port = uri.getPort();
            String query = uri.getRawQuery();
            if ("budboost.com.br".equals(host)) {
                String fragment = uri.getRawFragment();
                return "https".equals(scheme) && port == -1 && "/nfc".equals(path) && query == null
                        && fragment != null && fragment.startsWith("/nfc?") && fragment.length() > 5;
            }
            if ("opengym".equals(scheme) && port == -1) {
                if ("exercise".equals(host)) return path.matches("/+[A-Za-z0-9_-]{1,64}/*");
                if (!path.matches("/*")) return false;
                return "start".equals(host) || "checkin".equals(host)
                        || ("nfc".equals(host) && query != null && !query.isEmpty());
            }
            boolean legacyWeb = ("https".equals(scheme) && (port == -1 || port == 443))
                    || ("http".equals(scheme) && (port == -1 || port == 80));
            return legacyWeb && ("opengym.ch".equals(host) || "www.opengym.ch".equals(host))
                    && ("/nfc".equals(path) || "/nfc/".equals(path) || "/nfc.html".equals(path))
                    && query != null && !query.isEmpty();
        } catch (URISyntaxException e) {
            return false;
        }
    }

    static String firstTagLink(Stream<String> urls) {
        String url = urls.filter(Objects::nonNull).findFirst().orElse(null);
        return isOurLink(url) ? url : null;
    }

    private static String recordUrl(NdefRecord record) {
        short tnf = record.getTnf();
        if (tnf != NdefRecord.TNF_ABSOLUTE_URI
                && (tnf != NdefRecord.TNF_WELL_KNOWN || !Arrays.equals(record.getType(), NdefRecord.RTD_URI))) return null;
        Uri uri = record.toUri();
        return uri == null ? null : uri.toString();
    }

    private void passOn(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!NfcAdapter.ACTION_NDEF_DISCOVERED.equals(action) && !Intent.ACTION_VIEW.equals(action)) return;
        Uri uri = intent.getData();
        if (uri == null || !isOurLink(uri.toString())) return;
        JSObject ev = new JSObject();
        ev.put("url", uri.toString());
        notifyListeners("open", ev, true);
    }

    private NfcAdapter adapter() {
        return getActivity() == null ? null : NfcAdapter.getDefaultAdapter(getActivity());
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        NfcAdapter a = adapter();
        JSObject r = new JSObject();
        r.put("supported", a != null);
        r.put("enabled", a != null && a.isEnabled());
        call.resolve(r);
    }

    @PluginMethod
    public void write(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty() || url.length() > MAX_URL_LENGTH) {
            call.reject("url is required", "failed");
            return;
        }
        final NdefMessage message;
        try {
            message = new NdefMessage(new NdefRecord[] { NdefRecord.createUri(url) });
        } catch (IllegalArgumentException e) {
            call.reject("url is required", "failed");
            return;
        }
        startReader(call, (session, tag) -> writeTo(session, tag, message));
    }

    @PluginMethod
    public void read(PluginCall call) {
        startReader(call, this::readFrom);
    }

    private void startReader(PluginCall call, ReaderAction action) {
        AppCompatActivity activity = getActivity();
        if (activity == null) {
            call.reject("this phone has no NFC", "unsupported");
            return;
        }
        activity.runOnUiThread(() -> {
            NfcAdapter adapter = NfcAdapter.getDefaultAdapter(activity);
            if (adapter == null) {
                call.reject("this phone has no NFC", "unsupported");
                return;
            }
            if (!adapter.isEnabled()) {
                call.reject("NFC is disabled", "disabled");
                return;
            }
            if (!activity.getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) {
                call.reject("the activity is not in the foreground", "cancelled");
                return;
            }
            if (pending != null) settle(pending, null, "cancelled", "replaced by a newer request");
            ReaderSession session = new ReaderSession(activity, adapter, call);
            pending = session;
            try {
                adapter.enableReaderMode(activity, tag -> {
                    if (pending == session && session.foundTag.compareAndSet(false, true)) action.onTag(session, tag);
                }, READER_FLAGS, null);
            } catch (SecurityException e) {
                settle(session, null, "denied", "NFC permission is unavailable");
            } catch (UnsupportedOperationException e) {
                settle(session, null, "unsupported", "this phone has no NFC");
            } catch (RuntimeException e) {
                settle(session, null, "failed", "could not start the NFC reader");
            }
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        ReaderSession session = pending;
        Activity activity = session == null ? getActivity() : session.activity;
        if (activity == null) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            cancelReader();
            call.resolve();
        });
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        cancelReader();
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        cancelReader();
    }

    private void cancelReader() {
        if (pending != null) settle(pending, null, "cancelled", "cancelled");
    }

    /** On the UI thread: an earlier NFC callback never settles the newer reader. */
    private void settle(ReaderSession session, JSObject value, String code, String why) {
        if (pending != session) return;
        pending = null;
        try { session.adapter.disableReaderMode(session.activity); } catch (RuntimeException ignored) { /* already off */ }
        if (code == null) session.call.resolve(value);
        else session.call.reject(why, code);
    }

    private void finish(ReaderSession session, JSObject value, String code, String why) {
        session.activity.runOnUiThread(() -> settle(session, value, code, why));
    }

    private void readFrom(ReaderSession session, Tag tag) {
        try {
            Ndef ndef = Ndef.get(tag);
            if (ndef == null) {
                finish(session, null, "unsupported", "the sticker does not contain NDEF");
                return;
            }
            NdefMessage message = ndef.getCachedNdefMessage();
            String url = message == null ? null : firstTagLink(Arrays.stream(message.getRecords()).map(NfcTagsPlugin::recordUrl));
            if (url == null) {
                finish(session, null, "failed", "the sticker does not contain a BudBoost link");
                return;
            }
            JSObject value = new JSObject();
            value.put("url", url);
            finish(session, value, null, null);
        } catch (RuntimeException e) {
            finish(session, null, "failed", "could not read the NFC sticker");
        }
    }

    /** On the adapter's own thread: one sticker, written or refused, ends the write. */
    private void writeTo(ReaderSession session, Tag tag, NdefMessage message) {
        String code = null, why = null;
        try {
            Ndef ndef = Ndef.get(tag);
            if (ndef != null) {
                ndef.connect();
                try {
                    if (pending != session) return;
                    if (!ndef.isWritable()) { code = "read-only"; why = "the sticker is read-only"; }
                    else if (ndef.getMaxSize() < message.getByteArrayLength()) { code = "too-small"; why = "the sticker is too small"; }
                    else ndef.writeNdefMessage(message);
                } finally {
                    try { ndef.close(); } catch (IOException ignored) { /* gone already */ }
                }
            } else {
                NdefFormatable blank = NdefFormatable.get(tag);
                if (blank == null) { code = "unsupported"; why = "the sticker cannot hold NDEF"; }
                else {
                    blank.connect();
                    try { if (pending == session) blank.format(message); }
                    finally { try { blank.close(); } catch (IOException ignored) { /* gone already */ } }
                }
            }
        } catch (IOException | FormatException | RuntimeException e) {
            // Moved away too soon, or a sticker that answered oddly: the sheet offers to try again.
            code = "failed";
            why = String.valueOf(e.getMessage());
        }
        JSObject value = new JSObject();
        value.put("written", true);
        finish(session, value, code, why);
    }
}
