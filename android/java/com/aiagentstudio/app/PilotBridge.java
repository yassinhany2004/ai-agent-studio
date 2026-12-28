package com.aiagentstudio.app;

import android.webkit.WebView;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Connects the accessibility service (which captures frames and performs
 * gestures) to the WebView SPA that renders the Screen Pilot page.
 */
public final class PilotBridge {
    private static WebView attached;

    private PilotBridge() {}

    static synchronized void attach(WebView webView) {
        attached = webView;
    }

    static synchronized void detach(WebView webView) {
        if (attached == webView) attached = null;
    }

    static void emitFrame(final String dataUrl, final int width, final int height) {
        final WebView view;
        synchronized (PilotBridge.class) {
            view = attached;
        }
        if (view == null || dataUrl == null) return;
        try {
            JSONObject detail = new JSONObject();
            detail.put("dataUrl", dataUrl);
            detail.put("width", width);
            detail.put("height", height);
            final String js = "window.dispatchEvent(new CustomEvent('aias-native-frame',{detail:"
                    + detail.toString() + "}));";
            view.post(new Runnable() {
                @Override
                public void run() {
                    view.evaluateJavascript(js, null);
                }
            });
        } catch (JSONException ignored) {
            /* frame payload could not be encoded */
        }
    }
}
