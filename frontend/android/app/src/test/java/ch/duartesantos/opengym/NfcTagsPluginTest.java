package ch.duartesantos.opengym;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.util.stream.Stream;
import javax.xml.parsers.DocumentBuilderFactory;
import org.junit.Test;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

public class NfcTagsPluginTest {
    private static final String STICKER = "https://budboost.com.br/nfc#/nfc?do=checkin&card=local-card";
    private static final String LEGACY = "https://opengym.ch/nfc?do=start";
    private static final String ANDROID = "http://schemas.android.com/apk/res/android";

    @Test
    public void acceptsCanonicalBudBoostAndRecognizedLegacyTags() {
        assertTrue(NfcTagsPlugin.isOurLink(STICKER));
        assertTrue(NfcTagsPlugin.isOurLink(LEGACY));
        assertTrue(NfcTagsPlugin.isOurLink("https://www.opengym.ch/nfc/?do=start"));
        assertTrue(NfcTagsPlugin.isOurLink("https://opengym.ch/nfc.html?ex=0025"));
        assertTrue(NfcTagsPlugin.isOurLink("opengym://nfc?do=start"));
        assertTrue(NfcTagsPlugin.isOurLink("opengym://start"));
        assertTrue(NfcTagsPlugin.isOurLink("opengym://checkin?start=1"));
        assertTrue(NfcTagsPlugin.isOurLink("opengym://exercise/0025"));
    }

    @Test
    public void rejectsNonCanonicalOrUnrelatedDestinations() {
        for (String url : new String[] {
                "http://budboost.com.br/nfc#/nfc?do=start",
                "https://someone@budboost.com.br/nfc#/nfc?do=start",
                "https://budboost.com.br:8080/nfc#/nfc?do=start",
                "https://budboost.com.br.example/nfc#/nfc?do=start",
                "https://budboost.com.br/nfc-extra#/nfc?do=start",
                "https://budboost.com.br/%6efc#/nfc?do=start",
                "https://budboost.com.br/nfc?do=start",
                "https://budboost.com.br/nfc?external=1#/nfc?do=start",
                "https://budboost.com.br/nfc#/settings?do=start",
                "https://budboost.com.br/nfc#/nfc?",
                "https://opengym.ch/other?do=start",
                "opengym://oidc",
                "opengym://exercise/0025/other",
                "javascript:alert(1)",
                STICKER + "x".repeat(512),
        }) assertFalse(url, NfcTagsPlugin.isOurLink(url));
    }

    @Test
    public void forwardsOnlyTheFirstUriAndPreservesItsFragment() {
        assertEquals(STICKER, NfcTagsPlugin.firstTagLink(Stream.of(null, STICKER, LEGACY)));
        assertEquals(LEGACY, NfcTagsPlugin.firstTagLink(Stream.of(LEGACY, STICKER)));
        assertNull(NfcTagsPlugin.firstTagLink(Stream.of(null, "https://example.org/nfc", STICKER)));
        assertNull(NfcTagsPlugin.firstTagLink(Stream.of((String) null)));
    }

    @Test
    public void manifestRoutesBothAndroidNfcIntentsWithoutChangingLegacyFilters() throws Exception {
        DocumentBuilderFactory parser = DocumentBuilderFactory.newInstance();
        parser.setNamespaceAware(true);
        NodeList filters = parser.newDocumentBuilder().parse(new File("src/main/AndroidManifest.xml"))
                .getElementsByTagName("intent-filter");
        assertTrue(hasFilter(filters, "android.intent.action.VIEW", "https", "budboost.com.br", "path", "/nfc", true));
        assertTrue(hasFilter(filters, "android.nfc.action.NDEF_DISCOVERED", "https", "budboost.com.br", "path", "/nfc", false));
        assertTrue(hasFilter(filters, "android.nfc.action.NDEF_DISCOVERED", "https", "opengym.ch", "pathPrefix", "/nfc", false));
        assertTrue(hasFilter(filters, "android.intent.action.VIEW", "opengym", "", "path", "", false));
    }

    private static boolean hasFilter(NodeList filters, String action, String scheme, String host, String pathAttr, String path,
            boolean autoVerify) {
        for (int i = 0; i < filters.getLength(); i++) {
            Element filter = (Element) filters.item(i);
            Element owner = (Element) filter.getParentNode();
            if (!".MainActivity".equals(owner.getAttributeNS(ANDROID, "name"))) continue;
            if (autoVerify != "true".equals(filter.getAttributeNS(ANDROID, "autoVerify"))) continue;
            NodeList actions = filter.getElementsByTagName("action");
            if (actions.getLength() != 1 || !action.equals(((Element) actions.item(0)).getAttributeNS(ANDROID, "name"))) continue;
            NodeList data = filter.getElementsByTagName("data");
            for (int j = 0; j < data.getLength(); j++) {
                Element entry = (Element) data.item(j);
                if (scheme.equals(entry.getAttributeNS(ANDROID, "scheme")) && host.equals(entry.getAttributeNS(ANDROID, "host"))
                        && path.equals(entry.getAttributeNS(ANDROID, pathAttr))) return true;
            }
        }
        return false;
    }
}
