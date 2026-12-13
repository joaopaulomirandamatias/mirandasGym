package ch.duartesantos.opengym;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import com.android.billingclient.api.AccountIdentifiers;
import com.android.billingclient.api.BillingClient;
import com.android.billingclient.api.BillingClientStateListener;
import com.android.billingclient.api.BillingFlowParams;
import com.android.billingclient.api.BillingResult;
import com.android.billingclient.api.PendingPurchasesParams;
import com.android.billingclient.api.ProductDetails;
import com.android.billingclient.api.Purchase;
import com.android.billingclient.api.QueryProductDetailsParams;
import com.android.billingclient.api.QueryPurchasesParams;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/** Play-only discovery and purchase UI. The BudBoost API alone verifies and consumes tokens. */
@CapacitorPlugin(name = "BuddyPlayBilling")
public class BuddyPlayBillingPlugin extends Plugin {
    private static final String PLAY_STORE = "com.android.vending";
    private static final String INAPP = BillingClient.ProductType.INAPP;
    private static final int MAX_PRODUCTS = 12;
    private static final Pattern PRODUCT = Pattern.compile("[a-z0-9][a-z0-9._-]{0,149}");
    private static final Pattern ACCOUNT = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final Pattern TOKEN = Pattern.compile("[A-Za-z0-9._~+/=\\-]{8,4096}");
    private final Handler main = new Handler(Looper.getMainLooper());
    private final List<ConnectionRequest> waiting = new ArrayList<>();
    private BillingClient client;
    private boolean connected;
    private boolean connecting;
    private int connectionAttempt;
    private boolean destroyed;
    private long openedAt;
    private boolean leftForPlay;

    private record ConnectionRequest(PluginCall call, Runnable run) {}

    @PluginMethod
    public void availability(PluginCall call) {
        call.resolve(new JSObject().put("available", billingAvailable()));
    }

    @PluginMethod
    public void queryProducts(PluginCall call) {
        JSArray raw = call.getArray("productIds");
        List<String> ids = productIds(raw);
        if (ids == null) {
            call.reject("Invalid Play product list", "play-invalid-input");
            return;
        }
        queryDetails(call, ids, details -> {
            JSArray products = new JSArray();
            for (ProductDetails item : details) {
                if (!ids.contains(item.getProductId()) || !INAPP.equals(item.getProductType())) continue;
                ProductDetails.OneTimePurchaseOfferDetails offer = baseOffer(item);
                if (offer == null) continue;
                products.put(new JSObject().put("productId", item.getProductId()).put("title", item.getName())
                    .put("formattedPrice", offer.getFormattedPrice()).put("currencyCode", offer.getPriceCurrencyCode())
                    .put("priceMicros", Long.toString(offer.getPriceAmountMicros())));
            }
            call.resolve(new JSObject().put("products", products));
        });
    }

    @PluginMethod
    public void queryPurchases(PluginCall call) {
        String obfuscatedAccountId = call.getString("obfuscatedAccountId");
        if (!matches(ACCOUNT, obfuscatedAccountId)) {
            call.reject("Invalid Play account identity", "play-invalid-input");
            return;
        }
        withClient(call, () -> client.queryPurchasesAsync(QueryPurchasesParams.newBuilder().setProductType(INAPP).build(),
            (result, purchases) -> main.post(() -> {
                if (destroyed || !accept(call, result)) return;
                JSArray owned = new JSArray();
                for (Purchase purchase : purchases) {
                    AccountIdentifiers identifiers = purchase.getAccountIdentifiers();
                    int state = purchase.getPurchaseState();
                    List<String> products = purchase.getProducts();
                    String token = purchase.getPurchaseToken();
                    if (identifiers == null || !obfuscatedAccountId.equals(identifiers.getObfuscatedAccountId()) ||
                        purchase.getQuantity() != 1 || products.size() != 1 || !matches(PRODUCT, products.get(0)) ||
                        !matches(TOKEN, token) || (state != Purchase.PurchaseState.PENDING && state != Purchase.PurchaseState.PURCHASED)) continue;
                    owned.put(new JSObject().put("productId", products.get(0)).put("purchaseToken", token)
                        .put("state", state == Purchase.PurchaseState.PENDING ? "pending" : "purchased"));
                }
                call.resolve(new JSObject().put("purchases", owned));
            })));
    }

    @PluginMethod
    public void launchPurchase(PluginCall call) {
        String id = call.getString("productId");
        String account = call.getString("obfuscatedAccountId");
        String quotedMicros = call.getString("priceMicros");
        String quotedCurrency = call.getString("currencyCode");
        if (!matches(PRODUCT, id) || !matches(ACCOUNT, account) || quotedMicros == null || quotedCurrency == null) {
            call.reject("Invalid Play purchase request", "play-invalid-input");
            return;
        }
        // Read a fresh ProductDetails; the value shown before the tap must still match Play.
        queryDetails(call, Collections.singletonList(id), details -> {
            ProductDetails item = details.stream().filter(candidate -> id.equals(candidate.getProductId()) && INAPP.equals(candidate.getProductType()))
                .findFirst().orElse(null);
            ProductDetails.OneTimePurchaseOfferDetails offer = item == null ? null : baseOffer(item);
            if (offer == null || !Long.toString(offer.getPriceAmountMicros()).equals(quotedMicros) ||
                !Objects.equals(quotedCurrency, offer.getPriceCurrencyCode())) {
                call.reject("Google Play price or availability changed", "play-offer-changed");
                return;
            }
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                call.reject("Play purchase UI unavailable", "play-unavailable");
                return;
            }
            if (openedAt != 0 && SystemClock.elapsedRealtime() - openedAt < 120_000) {
                call.reject("Play purchase UI is already active", "play-busy");
                return;
            }
            BillingFlowParams.ProductDetailsParams.Builder detail = BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(item);
            String offerToken = offer.getOfferToken();
            if (offerToken != null && !offerToken.isEmpty()) detail.setOfferToken(offerToken);
            BillingFlowParams params = BillingFlowParams.newBuilder().setProductDetailsParamsList(Collections.singletonList(detail.build()))
                .setObfuscatedAccountId(account).build();
            BillingResult result = client.launchBillingFlow(activity, params);
            if (!accept(call, result)) return;
            openedAt = SystemClock.elapsedRealtime();
            leftForPlay = false;
            call.resolve(new JSObject().put("status", "launched"));
        });
    }

    private static boolean matches(Pattern pattern, String value) {
        return value != null && pattern.matcher(value).matches();
    }

    private static List<String> productIds(JSArray raw) {
        if (raw == null || raw.length() < 1 || raw.length() > MAX_PRODUCTS) return null;
        Set<String> ids = new LinkedHashSet<>();
        for (int i = 0; i < raw.length(); i++) {
            String id = raw.optString(i, "");
            if (!matches(PRODUCT, id) || !ids.add(id)) return null;
        }
        return new ArrayList<>(ids);
    }

    private static ProductDetails.OneTimePurchaseOfferDetails baseOffer(ProductDetails product) {
        List<ProductDetails.OneTimePurchaseOfferDetails> offers = product.getOneTimePurchaseOfferDetailsList();
        if (offers == null || offers.isEmpty()) {
            ProductDetails.OneTimePurchaseOfferDetails single = product.getOneTimePurchaseOfferDetails();
            return isBaseOffer(single) ? single : null;
        }
        ProductDetails.OneTimePurchaseOfferDetails selected = null;
        for (ProductDetails.OneTimePurchaseOfferDetails offer : offers) {
            if (!isBaseOffer(offer)) continue;
            if (selected != null) return null;
            selected = offer;
        }
        return selected;
    }

    private static boolean isBaseOffer(ProductDetails.OneTimePurchaseOfferDetails offer) {
        return offer != null && offer.getPreorderDetails() == null && offer.getRentalDetails() == null &&
            (offer.getOfferId() == null || offer.getOfferId().isEmpty()) && offer.getPriceAmountMicros() > 0 &&
            offer.getFormattedPrice() != null && !offer.getFormattedPrice().trim().isEmpty();
    }

    private void queryDetails(PluginCall call, List<String> ids, Consumer<List<ProductDetails>> found) {
        List<QueryProductDetailsParams.Product> products = new ArrayList<>();
        for (String id : ids) products.add(QueryProductDetailsParams.Product.newBuilder().setProductId(id).setProductType(INAPP).build());
        QueryProductDetailsParams query = QueryProductDetailsParams.newBuilder().setProductList(products).build();
        withClient(call, () -> client.queryProductDetailsAsync(query, (result, details) -> main.post(() -> {
            if (destroyed || !accept(call, result)) return;
            found.accept(details.getProductDetailsList());
        })));
    }

    private boolean billingAvailable() {
        String installer = null;
        try {
            PackageManager packages = getContext().getPackageManager();
            String own = getContext().getPackageName();
            installer = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                ? packages.getInstallSourceInfo(own).getInstallingPackageName() : packages.getInstallerPackageName(own);
        } catch (PackageManager.NameNotFoundException | SecurityException ex) {
            // A missing installer is handled by the same policy as an unknown installer.
        }
        return allowsInstallSource(installer, BuildConfig.DEBUG, BuildConfig.PLAY_LICENSE_TEST);
    }

    static boolean allowsInstallSource(String installer, boolean debuggable, boolean licenseTest) {
        return PLAY_STORE.equals(installer) || (debuggable && licenseTest);
    }

    private void withClient(PluginCall call, Runnable run) {
        main.post(() -> {
            if (destroyed || !billingAvailable()) {
                call.reject("Play Billing is unavailable", "play-unavailable");
                return;
            }
            if (client == null) client = BillingClient.newBuilder(getContext())
                .setListener((result, ignored) -> main.post(() -> purchaseUpdated(result)))
                .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
                .enableAutoServiceReconnection().build();
            if (connected) { run.run(); return; }
            waiting.add(new ConnectionRequest(call, run));
            if (connecting) return;
            connecting = true;
            int attempt = ++connectionAttempt;
            main.postDelayed(() -> connectionFinished(attempt, false), 12_000);
            client.startConnection(new BillingClientStateListener() {
                @Override public void onBillingSetupFinished(BillingResult result) {
                    main.post(() -> connectionFinished(attempt, result.getResponseCode() == BillingClient.BillingResponseCode.OK));
                }
                @Override public void onBillingServiceDisconnected() { /* Automatic reconnection handles subsequent queries. */ }
            });
        });
    }

    private void connectionFinished(int attempt, boolean ready) {
        if (destroyed || !connecting || attempt != connectionAttempt) return;
        connecting = false;
        connected = ready;
        if (!ready && client != null) {
            client.endConnection();
            client = null;
        }
        List<ConnectionRequest> queued = new ArrayList<>(waiting);
        waiting.clear();
        for (ConnectionRequest request : queued) {
            if (ready) request.run().run();
            else request.call().reject("Google Play Billing connection unavailable", "play-unavailable");
        }
    }

    private static boolean accept(PluginCall call, BillingResult result) {
        int code = result.getResponseCode();
        if (code == BillingClient.BillingResponseCode.OK) return true;
        String reason = switch (code) {
            case BillingClient.BillingResponseCode.USER_CANCELED -> "play-cancelled";
            case BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> "play-already-owned";
            case BillingClient.BillingResponseCode.ITEM_UNAVAILABLE -> "play-offer-changed";
            default -> "play-unavailable";
        };
        call.reject("Google Play Billing request did not complete", reason);
        return false;
    }

    private void purchaseUpdated(BillingResult result) {
        if (destroyed) return;
        openedAt = 0;
        leftForPlay = false;
        int code = result.getResponseCode();
        String status = code == BillingClient.BillingResponseCode.USER_CANCELED ? "cancelled"
            : code == BillingClient.BillingResponseCode.OK || code == BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED ? "changed" : "unavailable";
        notifyListeners("purchasesUpdated", new JSObject().put("status", status));
    }

    @Override protected void handleOnPause() {
        if (openedAt != 0) leftForPlay = true;
    }

    @Override protected void handleOnResume() {
        if (client == null) return;
        if (leftForPlay) { openedAt = 0; leftForPlay = false; }
        notifyListeners("purchasesUpdated", new JSObject().put("status", "changed"));
    }

    @Override protected void handleOnDestroy() {
        destroyed = true;
        main.removeCallbacksAndMessages(null);
        for (ConnectionRequest request : waiting) request.call().reject("Play Billing closed", "play-unavailable");
        waiting.clear();
        if (client != null) client.endConnection();
    }
}
