package com.aiagentstudio.app;

import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;

/**
 * The phone actions the agent can ask for, as plain results.
 *
 * Kept separate from NativeBridge so the same calls serve both the WebView page
 * and the app's own link service; each one answers with the JSON the tools read.
 */
public final class NativeActions {
    private NativeActions() {}

    public static JSONObject ok() {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", true);
        } catch (Exception ignored) {
            /* JSONObject always accepts a boolean */
        }
        return out;
    }

    public static JSONObject fail(String message) {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", false);
            out.put("output", message);
            out.put("error", message);
        } catch (Exception ignored) {
            /* nothing else to do */
        }
        return out;
    }

    /** Open an app by label or package; a fragment like "insta" is enough. */
    public static JSONObject openApp(Context context, String query) {
        String wanted = query == null ? "" : query.trim();
        if (wanted.isEmpty()) return fail("Empty app name");
        try {
            PackageManager pm = context.getPackageManager();
            List<ApplicationInfo> apps = pm.getInstalledApplications(0);
            String lower = wanted.toLowerCase(Locale.ROOT);
            String target = null;
            String label = null;
            for (ApplicationInfo info : apps) {
                if (info != null && info.packageName.equalsIgnoreCase(wanted)) {
                    target = info.packageName;
                    label = String.valueOf(info.loadLabel(pm));
                    break;
                }
            }
            if (target == null) {
                for (ApplicationInfo info : apps) {
                    if (info == null || pm.getLaunchIntentForPackage(info.packageName) == null) continue;
                    if (String.valueOf(info.loadLabel(pm)).toLowerCase(Locale.ROOT).equals(lower)) {
                        target = info.packageName;
                        label = String.valueOf(info.loadLabel(pm));
                        break;
                    }
                }
            }
            if (target == null) {
                for (ApplicationInfo info : apps) {
                    if (info == null || pm.getLaunchIntentForPackage(info.packageName) == null) continue;
                    if (String.valueOf(info.loadLabel(pm)).toLowerCase(Locale.ROOT).contains(lower)) {
                        target = info.packageName;
                        label = String.valueOf(info.loadLabel(pm));
                        break;
                    }
                }
            }
            if (target == null) return fail("No installed app matches that name");
            Intent launch = pm.getLaunchIntentForPackage(target);
            if (launch == null) return fail("That app has no launch screen");
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(launch);
            JSONObject out = ok();
            out.put("package", target);
            out.put("label", label);
            out.put("output", "Opened " + label);
            return out;
        } catch (Exception e) {
            return fail(e.getClass().getSimpleName());
        }
    }

    public static JSONObject listApps(Context context) {
        try {
            PackageManager pm = context.getPackageManager();
            List<String[]> rows = new ArrayList<String[]>();
            for (ApplicationInfo info : pm.getInstalledApplications(0)) {
                if (info == null || pm.getLaunchIntentForPackage(info.packageName) == null) continue;
                rows.add(new String[] { String.valueOf(info.loadLabel(pm)), info.packageName });
            }
            Collections.sort(rows, new Comparator<String[]>() {
                @Override
                public int compare(String[] a, String[] b) {
                    return a[0].compareToIgnoreCase(b[0]);
                }
            });
            JSONArray apps = new JSONArray();
            StringBuilder text = new StringBuilder();
            for (int i = 0; i < rows.size() && i < 300; i++) {
                JSONObject row = new JSONObject();
                row.put("label", rows.get(i)[0]);
                row.put("package", rows.get(i)[1]);
                apps.put(row);
                text.append(rows.get(i)[0]).append(" — ").append(rows.get(i)[1]).append('\n');
            }
            JSONObject out = ok();
            out.put("count", Math.min(rows.size(), 300));
            out.put("apps", apps);
            out.put("output", text.toString().trim());
            return out;
        } catch (Exception e) {
            return fail(e.getClass().getSimpleName());
        }
    }

    public static JSONObject listPhotos(Context context, int limit) {
        int max = limit <= 0 ? 40 : Math.min(limit, 100);
        Cursor cursor = null;
        try {
            JSONArray photos = new JSONArray();
            StringBuilder text = new StringBuilder();
            cursor = context.getContentResolver().query(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    new String[] {
                            MediaStore.Images.Media._ID,
                            MediaStore.Images.Media.DISPLAY_NAME,
                            MediaStore.Images.Media.SIZE,
                            MediaStore.Images.Media.MIME_TYPE
                    },
                    null, null,
                    MediaStore.Images.Media.DATE_ADDED + " DESC");
            if (cursor != null) {
                while (cursor.moveToNext() && photos.length() < max) {
                    long id = cursor.getLong(0);
                    String name = String.valueOf(cursor.getString(1));
                    long size = cursor.getLong(2);
                    JSONObject row = new JSONObject();
                    row.put("name", name);
                    row.put("size", size);
                    row.put("mime", String.valueOf(cursor.getString(3)));
                    row.put("uri", ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id).toString());
                    photos.put(row);
                    text.append(name).append(" (").append(size).append(" bytes)\n");
                }
            }
            JSONObject out = ok();
            out.put("count", photos.length());
            out.put("photos", photos);
            out.put("output", text.toString().trim());
            return out;
        } catch (Exception e) {
            return fail(e.getClass().getSimpleName());
        } finally {
            if (cursor != null) cursor.close();
        }
    }

    public static JSONObject listFiles(Context context) {
        try {
            JSONArray files = new JSONArray();
            StringBuilder text = new StringBuilder();
            File dir = context.getExternalFilesDir(null);
            if (dir != null && dir.isDirectory()) {
                File[] list = dir.listFiles();
                if (list != null) {
                    for (File f : list) {
                        if (f == null || !f.isFile()) continue;
                        JSONObject row = new JSONObject();
                        row.put("name", f.getName());
                        row.put("size", f.length());
                        files.put(row);
                        text.append(f.getName()).append(" (").append(f.length()).append(" bytes)\n");
                    }
                }
            }
            JSONObject out = ok();
            out.put("count", files.length());
            out.put("files", files);
            out.put("output", text.toString().trim());
            return out;
        } catch (Exception e) {
            return fail(e.getClass().getSimpleName());
        }
    }
}
