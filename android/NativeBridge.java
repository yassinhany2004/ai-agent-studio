package com.aiagentstudio.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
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

    /** Installed apps that can be launched, newest label first, for the agent to pick from. */
    @JavascriptInterface
    public String listApps() {
        try {
            PackageManager pm = activity.getPackageManager();
            java.util.List<ApplicationInfo> apps = pm.getInstalledApplications(0);
            org.json.JSONArray out = new org.json.JSONArray();
            java.util.List<String[]> rows = new java.util.ArrayList<String[]>();
            for (ApplicationInfo info : apps) {
                if (info == null) continue;
                Intent launch = pm.getLaunchIntentForPackage(info.packageName);
                if (launch == null) continue;
                String label = String.valueOf(info.loadLabel(pm));
                rows.add(new String[] { label, info.packageName });
            }
            java.util.Collections.sort(rows, new java.util.Comparator<String[]>() {
                @Override
                public int compare(String[] a, String[] b) {
                    return a[0].compareToIgnoreCase(b[0]);
                }
            });
            for (int i = 0; i < rows.size() && i < 300; i++) {
                JSONObject row = new JSONObject();
                row.put("label", rows.get(i)[0]);
                row.put("package", rows.get(i)[1]);
                out.put(row);
            }
            JSONObject payload = new JSONObject();
            payload.put("ok", true);
            payload.put("count", Math.min(rows.size(), 300));
            payload.put("apps", out);
            return payload.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + e.getClass().getSimpleName() + "\"}";
        }
    }

    /**
     * Open an app by label or package name. Label matching is case-insensitive
     * and accepts a fragment ("insta" opens Instagram), which is how a model
     * names apps when it has only the user's words to go on.
     */
    @JavascriptInterface
    public String openApp(String query) {
        String wanted = query == null ? "" : query.trim();
        if (wanted.isEmpty()) return "{\"ok\":false,\"error\":\"Empty app name\"}";
        try {
            PackageManager pm = activity.getPackageManager();
            String target = null;
            String label = null;
            java.util.List<ApplicationInfo> apps = pm.getInstalledApplications(0);
            String lower = wanted.toLowerCase(java.util.Locale.ROOT);
            for (ApplicationInfo info : apps) {
                if (info == null) continue;
                if (info.packageName.equalsIgnoreCase(wanted)) {
                    target = info.packageName;
                    label = String.valueOf(info.loadLabel(pm));
                    break;
                }
            }
            if (target == null) {
                for (ApplicationInfo info : apps) {
                    if (info == null) continue;
                    if (pm.getLaunchIntentForPackage(info.packageName) == null) continue;
                    String name = String.valueOf(info.loadLabel(pm)).toLowerCase(java.util.Locale.ROOT);
                    if (name.equals(lower)) {
                        target = info.packageName;
                        label = String.valueOf(info.loadLabel(pm));
                        break;
                    }
                }
            }
            if (target == null) {
                for (ApplicationInfo info : apps) {
                    if (info == null) continue;
                    if (pm.getLaunchIntentForPackage(info.packageName) == null) continue;
                    String name = String.valueOf(info.loadLabel(pm)).toLowerCase(java.util.Locale.ROOT);
                    if (name.contains(lower)) {
                        target = info.packageName;
                        label = String.valueOf(info.loadLabel(pm));
                        break;
                    }
                }
            }
            if (target == null) return "{\"ok\":false,\"error\":\"No installed app matches that name\"}";
            Intent launch = pm.getLaunchIntentForPackage(target);
            if (launch == null) return "{\"ok\":false,\"error\":\"That app has no launch screen\"}";
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(launch);
            JSONObject payload = new JSONObject();
            payload.put("ok", true);
            payload.put("package", target);
            payload.put("label", label);
            return payload.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + e.getClass().getSimpleName() + "\"}";
        }
    }

    /** Text on the current screen with tap coordinates, straight from the accessibility tree. */
    @JavascriptInterface
    public String readScreen() {
        try {
            return PilotAccessibilityService.execute(new JSONObject().put("type", "read"));
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"Accessibility service is off\"}";
        }
    }

    /** The most recent photos and images on the device, with size and a readable uri. */
    @JavascriptInterface
    public String listPhotos(int limit) {
        int max = limit <= 0 ? 40 : Math.min(limit, 100);
        org.json.JSONArray out = new org.json.JSONArray();
        Cursor cursor = null;
        try {
            cursor = activity.getContentResolver().query(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    new String[] {
                            MediaStore.Images.Media._ID,
                            MediaStore.Images.Media.DISPLAY_NAME,
                            MediaStore.Images.Media.SIZE,
                            MediaStore.Images.Media.DATE_ADDED,
                            MediaStore.Images.Media.MIME_TYPE
                    },
                    null, null,
                    MediaStore.Images.Media.DATE_ADDED + " DESC");
            if (cursor != null) {
                while (cursor.moveToNext() && out.length() < max) {
                    long id = cursor.getLong(0);
                    JSONObject row = new JSONObject();
                    row.put("name", String.valueOf(cursor.getString(1)));
                    row.put("size", cursor.getLong(2));
                    row.put("mime", String.valueOf(cursor.getString(4)));
                    row.put("uri", ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id).toString());
                    out.put(row);
                }
            }
            JSONObject payload = new JSONObject();
            payload.put("ok", true);
            payload.put("count", out.length());
            payload.put("photos", out);
            return payload.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + e.getClass().getSimpleName() + "\"}";
        } finally {
            if (cursor != null) cursor.close();
        }
    }

    /** Files this app owns on shared storage (its own folder), name and size. */
    @JavascriptInterface
    public String listFiles() {
        try {
            org.json.JSONArray out = new org.json.JSONArray();
            File dir = activity.getExternalFilesDir(null);
            if (dir != null && dir.isDirectory()) {
                File[] files = dir.listFiles();
                if (files != null) {
                    for (File f : files) {
                        if (f == null || !f.isFile()) continue;
                        JSONObject row = new JSONObject();
                        row.put("name", f.getName());
                        row.put("size", f.length());
                        out.put(row);
                    }
                }
            }
            JSONObject payload = new JSONObject();
            payload.put("ok", true);
            payload.put("count", out.length());
            payload.put("files", out);
            return payload.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + e.getClass().getSimpleName() + "\"}";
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
