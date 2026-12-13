package ch.duartesantos.opengym;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public final class BuddyPlayBillingInstallSourceTest {
    @Test public void distributedPlayBuildRequiresTheStoreInstaller() {
        assertTrue(BuddyPlayBillingPlugin.allowsInstallSource("com.android.vending", false, false));
        assertFalse(BuddyPlayBillingPlugin.allowsInstallSource("com.android.shell", false, false));
        assertFalse(BuddyPlayBillingPlugin.allowsInstallSource(null, false, false));
    }

    @Test public void localInstallRequiresBothDebugAndTheLicenseTestOptIn() {
        assertFalse(BuddyPlayBillingPlugin.allowsInstallSource("com.android.shell", true, false));
        assertFalse(BuddyPlayBillingPlugin.allowsInstallSource("com.android.shell", false, true));
        assertTrue(BuddyPlayBillingPlugin.allowsInstallSource("com.android.shell", true, true));
        assertTrue(BuddyPlayBillingPlugin.allowsInstallSource(null, true, true));
    }

    @Test public void ordinaryPlayVariantRejectsLocalInstallationWithItsGeneratedFlags() {
        assertFalse(BuddyPlayBillingPlugin.allowsInstallSource(
            "com.android.shell", BuildConfig.DEBUG, BuildConfig.PLAY_LICENSE_TEST));
    }
}
