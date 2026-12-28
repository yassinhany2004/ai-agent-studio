package com.aiagentstudio.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * JS bridge exposed to the local SPA as window.AIASNative.
 *
 * Only one safe operation is exposed: saving a text export into the public
 * Downloads folder (MediaStore on Android 10+, direct file on older versions).
 * That keeps report / session / persona exports working inside WebView, where
 * blob-anchor downloads are not supported.
 */
public final class NativeBridge {
    private final Activity activity;

    public NativeBridge(Activity activity) {
        this.activity = activity;
    }

    @JavascriptInterface
    public void saveText(String filename, String content, String mime) {
        try {
            String saved = save(activity, filename, content == null ? "" : content, mime == null ? "text/plain;charset=utf-8" : mime);
            toast("Saved: " + saved);
        } catch (Exception e) {
            toast("Save failed: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    /** Screen Pilot capability snapshot for the web UI. */
    @JavascriptInterface
    public String deviceControlInfo() {
        try {
            JSONObject info = new JSONObject();
            info.put("supported", true);
            info.put("sdk", Build.VERSION.SDK_INT);
            info.put("accessibility", PilotAccessibilityService.isConnected());
            info.put("canScreenshot", PilotAccessibilityService.canTakeScreenshot());
            return info.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    /** Open Android's Accessibility settings so the user can enable Screen Pilot control. */
    @JavascriptInterface
    public void openAccessibilitySettings() {
        try {
            Intent intent = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(intent);
        } catch (Exception ignored) {
            /* settings activity unavailable */
        }
    }

    /** Request one screen frame; delivered asynchronously as an aias-native-frame event. */
    @JavascriptInterface
    public String requestScreenshot() {
        return PilotAccessibilityService.requestFrame() ? "true" : "false";
    }

    /** Perform a single Screen Pilot action (JSON string); returns {"ok":bool,"error":...}. */
    @JavascriptInterface
    public String performControl(String json) {
        try {
            return PilotAccessibilityService.execute(new JSONObject(json == null ? "{}" : json));
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"Invalid action JSON\"}";
        }
    }

    private void toast(final String message) {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
            }
        });
    }

    private static String save(Activity activity, String filename, String content, String mime) throws Exception {
        String name = safeName(filename);
        String mimeType = baseMime(mime);
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        if (Build.VERSION.SDK_INT >= 29) {
            return saveToMediaStore(activity, name, bytes, mimeType);
        }
        return saveToLegacyDownloads(name, bytes);
    }

    private static String saveToMediaStore(Activity activity, String name, byte[] bytes, String mime) throws Exception {
        ContentResolver resolver = activity.getContentResolver();
        String relative = Environment.DIRECTORY_DOWNLOADS + "/AI Agent Studio";
        String dir = relative.endsWith("/") ? relative : relative + "/";
        String unique = uniqueMediaName(resolver, dir, name);

        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, unique);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, dir);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);

        Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (uri == null) throw new IOException("MediaStore insert failed");
        try {
            OutputStream out = resolver.openOutputStream(uri);
            if (out == null) throw new IOException("Cannot open output stream");
            try {
                out.write(bytes);
                out.flush();
            } finally {
                out.close();
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
        } catch (Exception e) {
            try {
                resolver.delete(uri, null, null);
            } catch (Exception ignored) {
                /* best-effort cleanup */
            }
            throw e;
        }
        return dir + unique;
    }

    private static String uniqueMediaName(ContentResolver resolver, String dir, String name) {
        String base = name;
        String ext = "";
        int dot = name.lastIndexOf('.');
        if (dot > 0 && dot < name.length() - 1) {
            base = name.substring(0, dot);
            ext = name.substring(dot);
        }
        for (int i = 1; i < 1000; i++) {
            String candidate = i == 1 ? name : base + " (" + i + ")" + ext;
            Cursor c = null;
            try {
                c = resolver.query(
                        MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                        new String[] { MediaStore.MediaColumns._ID },
                        MediaStore.MediaColumns.DISPLAY_NAME + "=? AND " + MediaStore.MediaColumns.RELATIVE_PATH + "=?",
                        new String[] { candidate, dir },
                        null);
                if (c == null || !c.moveToFirst()) return candidate;
            } catch (Exception ignored) {
                return candidate;
            } finally {
                if (c != null) c.close();
            }
        }
        return System.currentTimeMillis() + "-" + name;
    }

    @SuppressWarnings("deprecation")
    private static String saveToLegacyDownloads(String name, byte[] bytes) throws Exception {
        File base = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        File dir = new File(base, "AI Agent Studio");
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("Cannot create Downloads/AI Agent Studio");
        String stem = name;
        String ext = "";
        int dot = name.lastIndexOf('.');
        if (dot > 0 && dot < name.length() - 1) {
            stem = name.substring(0, dot);
            ext = name.substring(dot);
        }
        File file = new File(dir, name);
        for (int i = 2; file.exists() && i < 1000; i++) {
            file = new File(dir, stem + " (" + i + ")" + ext);
        }
        FileOutputStream out = new FileOutputStream(file);
        try {
            out.write(bytes);
            out.flush();
        } finally {
            out.close();
        }
        try {
            MediaScannerConnection.scanFile(null, new String[] { file.getAbsolutePath() }, null, null);
        } catch (Exception ignored) {
            /* media scanner is optional */
        }
        return file.getAbsolutePath();
    }

    private static String safeName(String raw) {
        String name = raw == null ? "" : raw.trim();
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replaceAll("[\\x00-\\x1f<>:\"|?*\\\\/]", "_");
        if (name.isEmpty() || name.equals(".") || name.equals("..")) name = "ai-agent-studio.txt";
        if (name.length() > 120) {
            String ext = "";
            int dot = name.lastIndexOf('.');
            if (dot > 0 && name.length() - dot <= 12) ext = name.substring(dot);
            name = name.substring(0, 120 - ext.length()) + ext;
        }
        return name;
    }

    private static String baseMime(String raw) {
        String mime = raw == null ? "" : raw.trim().toLowerCase();
        int semi = mime.indexOf(';');
        if (semi >= 0) mime = mime.substring(0, semi).trim();
        if (mime.isEmpty() || !mime.contains("/")) return "application/octet-stream";
        return mime;
    }
}
