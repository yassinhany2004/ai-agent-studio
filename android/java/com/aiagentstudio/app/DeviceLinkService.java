package com.aiagentstudio.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * The phone's own link to the studio.
 *
 * One pairing, then this service holds the device stream for as long as the app
 * lives: jobs arrive over SSE, run through the accessibility service, and the
 * result goes back to the server. The token lives in SharedPreferences, so a
 * restart or a deploy never asks for a code again; a dropped network reconnects
 * with a backoff on its own.
 *
 * Everything the AI does lands in `log`, which the app's own screens read, so a
 * person can watch the phone being driven step by step.
 */
public class DeviceLinkService extends Service {
    public static final String PREFS = "aias_device";
    private static final String TOKEN = "token";
    private static final String DEVICE_ID = "device_id";
    private static final String CHANNEL = "aias-link";
    private static final int NOTIFICATION_ID = 4211;
    private static final int MAX_LOG = 200;

    public interface Listener {
        void onLinkState(String status, String deviceId, String message);
        void onAction(String line);
    }

    public static final List<String> log = Collections.synchronizedList(new ArrayList<String>());
    private static volatile String status = "idle";
    private static volatile String deviceId = "";
    private static volatile String message = "";
    private static volatile Listener listener;
    private static volatile DeviceLinkService instance;

    private final Handler main = new Handler(Looper.getMainLooper());
    private Thread worker;
    private volatile boolean running;

    /* ------------------------------------------------------------------ */
    /* Static access for the UI and the WebView bridge                     */
    /* ------------------------------------------------------------------ */

    public static String status() { return status; }
    public static String deviceId() { return deviceId; }
    public static String message() { return message; }

    public static void setListener(Listener next) { listener = next; }

    public static String token(Context context) {
        return prefs(context).getString(TOKEN, "");
    }

    public static boolean paired(Context context) {
        return token(context).length() > 0;
    }

    public static void unpair(Context context) {
        prefs(context).edit().remove(TOKEN).remove(DEVICE_ID).apply();
        stop(context);
        deviceId = "";
        setStatus("idle", "", "");
    }

    public static void start(Context context) {
        Intent intent = new Intent(context, DeviceLinkService.class);
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
        else context.startService(intent);
    }

    public static void stop(Context context) {
        context.stopService(new Intent(context, DeviceLinkService.class));
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static void setStatus(String next, String id, String note) {
        status = next;
        deviceId = id == null ? "" : id;
        message = note == null ? "" : note;
        final Listener current = listener;
        if (current != null) {
            new Handler(Looper.getMainLooper()).post(new Runnable() {
                @Override
                public void run() {
                    current.onLinkState(status, deviceId, message);
                }
            });
        }
    }

    static void record(String line) {
        String stamp = new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date());
        String entry = stamp + "  " + line;
        log.add(entry);
        while (log.size() > MAX_LOG) log.remove(0);
        final Listener current = listener;
        if (current != null) {
            new Handler(Looper.getMainLooper()).post(new Runnable() {
                @Override
                public void run() {
                    current.onAction(entry);
                }
            });
        }
    }

    /**
     * Pair with the six digits from the site. Blocks, so call it off the UI
     * thread; returns an error message or null on success.
     */
    public static String pairBlocking(Context context, String code, String name) {
        HttpURLConnection connection = null;
        try {
            // The site now issues six digits. The eight-character form is still
            // accepted so a code already on screen keeps working and the two
            // sides cannot drift apart again.
            String clean = code == null ? "" : code.toUpperCase().replaceAll("[\\s-]+", "");
            boolean sixDigits = clean.matches("\\d{6}");
            boolean eightChars = clean.matches("[A-Z0-9]{8}");
            if (!sixDigits && !eightChars) return "Enter the code shown on the site: six digits (or the eight-character code).";
            JSONObject body = new JSONObject();
            body.put("code", clean);
            body.put("name", name == null || name.isEmpty() ? "My phone" : name);
            body.put("platform", "android");
            connection = open("POST", origin() + "api/device/pair", null);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setDoOutput(true);
            OutputStream out = connection.getOutputStream();
            try {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
                out.flush();
            } finally {
                out.close();
            }
            int code2 = connection.getResponseCode();
            if (code2 != 200) return "That code is wrong or expired.";
            String text = readAll(connection);
            JSONObject answer = new JSONObject(text);
            String token = answer.optString("token", "");
            String id = answer.optString("deviceId", "");
            if (token.isEmpty() || id.isEmpty()) return "The server did not return a device token.";
            prefs(context).edit().putString(TOKEN, token).putString(DEVICE_ID, id).apply();
            deviceId = id;
            record("paired as " + id);
            return null;
        } catch (Exception e) {
            String where = lastHostTried.isEmpty() ? "" : " (" + lastHostTried + ")";
            return "Could not reach the server: " + e.getClass().getSimpleName() + where;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /* ------------------------------------------------------------------ */
    /* Service lifecycle                                                   */
    /* ------------------------------------------------------------------ */

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForeground(NOTIFICATION_ID, notification(status.equals("connected") ? "متصل بالاستوديو" : "بيحاول يتصل…"));
        if (!running) {
            running = true;
            worker = new Thread(new Runnable() {
                @Override
                public void run() {
                    loop();
                }
            }, "aias-device-link");
            worker.start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        instance = null;
        setStatus("idle", deviceId, "");
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Phone link", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Keeps the phone paired with AI Agent Studio.");
        manager.createNotificationChannel(channel);
    }

    private Notification notification(String text) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        return builder
                .setContentTitle("AI Agent Studio")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
                .setOngoing(true)
                .build();
    }

    private void updateNotification(String text) {
        try {
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) manager.notify(NOTIFICATION_ID, notification(text));
        } catch (Exception ignored) {
            /* a notification is cosmetic */
        }
    }

    /* ------------------------------------------------------------------ */
    /* The stream                                                          */
    /* ------------------------------------------------------------------ */

    private void loop() {
        int attempt = 0;
        while (running) {
            String token = prefs(this).getString(TOKEN, "");
            if (token.isEmpty()) {
                setStatus("idle", "", "");
                running = false;
                return;
            }
            HttpURLConnection connection = null;
            try {
                setStatus(attempt == 0 ? "connected" : "connecting", deviceId, "");
                connection = open("GET", origin() + "api/device/stream", token);
                connection.setRequestProperty("Accept", "text/event-stream");
                connection.setReadTimeout(90_000);
                int code = connection.getResponseCode();
                if (code == 401) {
                    prefs(this).edit().remove(TOKEN).apply();
                    setStatus("error", "", "This phone was unpaired. Pair it again.");
                    running = false;
                    return;
                }
                if (code != 200) throw new IllegalStateException("HTTP " + code);
                attempt = 0;
                setStatus("connected", deviceId, "");
                updateNotification("متصل بالاستوديو");
                BufferedReader reader = new BufferedReader(new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8));
                String event = "message";
                StringBuilder data = new StringBuilder();
                String line;
                while (running && (line = reader.readLine()) != null) {
                    if (line.isEmpty()) {
                        if ("job".equals(event) && data.length() > 0) handleJob(data.toString());
                        event = "message";
                        data.setLength(0);
                        continue;
                    }
                    if (line.startsWith("event:")) event = line.substring(6).trim();
                    else if (line.startsWith("data:")) data.append(line.substring(5).trim());
                }
            } catch (Exception e) {
                resetOrigin();
                setStatus("connecting", deviceId, "");
                updateNotification("بيعيد الاتصال…");
            } finally {
                if (connection != null) connection.disconnect();
            }
            if (!running) break;
            attempt += 1;
            long wait = Math.min(30_000L, 1000L * attempt * attempt);
            try {
                Thread.sleep(wait);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        running = false;
    }

    private void handleJob(String raw) {
        String jobId = "";
        String kind = "";
        JSONObject payload = new JSONObject();
        try {
            JSONObject job = new JSONObject(raw);
            jobId = job.optString("id", "");
            kind = job.optString("kind", "");
            payload = job.optJSONObject("payload");
            if (payload == null) payload = new JSONObject();
        } catch (Exception e) {
            return;
        }
        if (jobId.isEmpty() || kind.isEmpty()) return;
        record("← " + kind);
        JSONObject result = new JSONObject();
        String image = null;
        try {
            if ("phone_shot".equals(kind)) {
                final String[] frame = new String[1];
                final Object lock = new Object();
                boolean asked = PilotAccessibilityService.requestFrameBlocking(6000, frame, lock);
                image = asked ? frame[0] : null;
                result.put("ok", image != null && image.length() > 0);
                result.put("output", image != null ? "Screenshot taken." : "The phone did not return a screenshot.");
            } else if ("phone_apps".equals(kind) && payload.optString("package", "").length() > 0) {
                result = NativeActions.openApp(this, payload.optString("package"));
            } else if ("phone_apps".equals(kind)) {
                result = NativeActions.listApps(this);
            } else if ("phone_tap".equals(kind)) {
                result = PilotAccessibilityService.runAction(action("tap", payload));
            } else if ("phone_swipe".equals(kind)) {
                result = PilotAccessibilityService.runAction(action("swipe", payload));
            } else if ("phone_type".equals(kind)) {
                result = PilotAccessibilityService.runAction(action("type", payload));
            } else if ("phone_keys".equals(kind)) {
                result = PilotAccessibilityService.runAction(action(payload.optString("key", "back"), payload));
            } else {
                result.put("ok", false);
                result.put("output", "The phone does not handle " + kind + " yet.");
            }
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("output", "Action failed: " + e.getClass().getSimpleName());
            } catch (Exception ignored) {
                /* never throw while reporting */
            }
        }
        String note = result.optString("output", "");
        record("→ " + (result.optBoolean("ok", false) ? "ok" : "failed") + (note.isEmpty() ? "" : " · " + note));
        postResult(jobId, result, image);
    }

    private static JSONObject action(String type, JSONObject payload) throws Exception {
        JSONObject out = new JSONObject();
        out.put("type", type);
        if ("tap".equals(type) || "swipe".equals(type)) {
            out.put("x", normalized(payload.optDouble("x", 0), true));
            out.put("y", normalized(payload.optDouble("y", 0), false));
            if ("swipe".equals(type)) {
                out.put("x2", normalized(payload.optDouble("x2", 0), true));
                out.put("y2", normalized(payload.optDouble("y2", 0), false));
            }
        } else if ("type".equals(type)) {
            out.put("text", payload.optString("text", ""));
        }
        return out;
    }

    /** The tools send pixels; the accessibility gestures take 0..1000. */
    private static double normalized(double pixels, boolean horizontal) {
        android.util.DisplayMetrics metrics = android.content.res.Resources.getSystem().getDisplayMetrics();
        double span = horizontal ? metrics.widthPixels : metrics.heightPixels;
        if (span <= 0) return 0;
        double value = (pixels / span) * 1000d;
        return Math.max(0d, Math.min(1000d, value));
    }

    private void postResult(String jobId, JSONObject result, String image) {
        HttpURLConnection connection = null;
        try {
            connection = open("POST", origin() + "api/device/jobs/" + jobId + "/result", prefs(this).getString(TOKEN, ""));
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setDoOutput(true);
            JSONObject body = new JSONObject();
            body.put("ok", result.optBoolean("ok", false));
            body.put("output", result.optString("output", ""));
            if (result.has("error")) body.put("error", result.optString("error", ""));
            if (image != null && image.length() > 0) body.put("image", image);
            OutputStream out = connection.getOutputStream();
            try {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
                out.flush();
            } finally {
                out.close();
            }
            connection.getResponseCode();
        } catch (Exception e) {
            record("! result not delivered: " + e.getClass().getSimpleName());
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /** The origin the last call went to, so a failure can name it. */
    static volatile String lastHostTried = "";
    /** Resolved once, then reused: the WebView and these calls share one build-time origin. */
    private static String resolvedOrigin = null;

    /**
     * The one address every device call uses. The WebView and this service read
     * the same build-time constant, so there is no second host to drift; the
     * fallback only covers the case where the phone cannot resolve the first
     * address at all. Resolution is done here, once, because HttpURLConnection
     * throws UnknownHostException deep inside connect() and that used to reach
     * the person as a bare class name with no address in it.
     */
    static String origin() {
        if (resolvedOrigin != null) return resolvedOrigin;
        String primary = AppConfig.APP_ORIGIN;
        String fallback = AppConfig.FALLBACK_ORIGIN == null ? "" : AppConfig.FALLBACK_ORIGIN;
        String[] list = (fallback.length() > 0 && !fallback.equals(primary))
                ? new String[]{primary, fallback}
                : new String[]{primary};
        for (String candidate : list) {
            lastHostTried = candidate;
            try {
                java.net.InetAddress.getByName(new URL(candidate).getHost());
                resolvedOrigin = candidate;
                record("using " + candidate);
                return candidate;
            } catch (Exception ignored) {
                record("cannot resolve " + candidate);
            }
        }
        // Nothing resolved: use the primary so the failure is the honest one.
        resolvedOrigin = primary;
        return primary;
    }

    /** Forget the resolved address, so the next attempt tries again from the top. */
    static void resetOrigin() {
        resolvedOrigin = null;
    }

    private static HttpURLConnection open(String method, String url, String token) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(20_000);
        connection.setReadTimeout(60_000);
        if (token != null && token.length() > 0) connection.setRequestProperty("Authorization", "Bearer " + token);
        return connection;
    }

    private static String readAll(HttpURLConnection connection) throws Exception {
        BufferedReader reader = new BufferedReader(new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8));
        StringBuilder out = new StringBuilder();
        String line;
        while ((line = reader.readLine()) != null) out.append(line);
        return out.toString();
    }
}
