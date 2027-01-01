package com.aiagentstudio.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;

/**
 * The phone's live screen, sent to the studio.
 *
 * The person grants screen capture once (the system's own dialog, started from
 * MainActivity). From then on this foreground service mirrors the display into
 * an ImageReader, turns the newest frame into a small JPEG and posts it to the
 * studio, where the Live Screen panel draws it.
 *
 * Two decisions worth knowing:
 *
 * 1. It is a *service*, not a loop in the activity. Android kills an activity's
 *    work the moment the app leaves the foreground, and the whole point is that
 *    the studio keeps seeing the phone while the AI drives other apps. A
 *    foreground service with a permanent notification is the only shape Android
 *    allows for that.
 * 2. The rate is driven by viewers. The studio answers every frame with how many
 *    panels are watching; with nobody watching the capture drops to one frame
 *    every five seconds instead of burning battery on a picture no one sees.
 *
 * Nothing is sent while sharing is off, and the token is the one the app already
 * paired with - this service adds no second credential.
 */
public class ScreenShareService extends Service {
    /** Stop action from the notification, and the intent the system uses to kill us. */
    public static final String ACTION_STOP = "com.aiagentstudio.app.STOP_SCREEN";

    private static final String CHANNEL = "aias-screen";
    private static final int NOTIFICATION_ID = 4212;
    private static final int EXTRA_CODE = 11;
    private static final String EXTRA_DATA = "screen_data";

    /** Wide enough to read a chat, small enough for a mobile uplink. */
    private static final int TARGET_WIDTH = 480;
    private static final int JPEG_QUALITY = 40;
    /** Watching: about one frame a second. Nobody watching: one every five. */
    private static final long INTERVAL_WATCHED = 900L;
    private static final long INTERVAL_IDLE = 5000L;
    /**
     * A mirror only produces a frame when something on the screen changes, so a
     * still phone would send nothing and the panel would decide it had stopped
     * sharing. The last frame is therefore re-sent on this beat, which keeps the
     * picture honest and the panel's "live" label true.
     */
    private static final long HEARTBEAT_WATCHED = 2500L;
    private static final long HEARTBEAT_IDLE = 5000L;
    /** A frame bigger than this is a mistake, not a screen; it is dropped. */
    private static final int MAX_BASE64 = 700_000;

    private static volatile boolean sharing = false;
    private static volatile int framesSent = 0;
    private static volatile int viewers = 0;
    private static volatile long lastFrameAt = 0;
    private static volatile String lastError = "";

    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private HandlerThread thread;
    private Handler handler;
    private int width;
    private int height;
    private volatile boolean capturing;
    private volatile boolean uploading;
    private long lastCaptureAt;
    private long lastPostAt;
    /** The newest JPEG, kept so a still screen still has something to send. */
    private byte[] lastJpeg;
    private final Runnable heartbeat = new Runnable() {
        @Override
        public void run() {
            if (!capturing) return;
            long interval = viewers > 0 ? HEARTBEAT_WATCHED : HEARTBEAT_IDLE;
            if (lastJpeg != null && !uploading && SystemClock.elapsedRealtime() - lastPostAt >= interval) {
                post(lastJpeg);
            }
            if (handler != null) handler.postDelayed(this, 1000);
        }
    };

    /* ------------------------------------------------------------------ */
    /* State for the UI                                                    */
    /* ------------------------------------------------------------------ */

    public static boolean isSharing() {
        return sharing;
    }

    public static int framesSent() {
        return framesSent;
    }

    public static int viewers() {
        return viewers;
    }

    public static long lastFrameAt() {
        return lastFrameAt;
    }

    public static String lastError() {
        return lastError;
    }

    public static void start(Context context, int resultCode, Intent data) {
        Intent intent = new Intent(context, ScreenShareService.class);
        intent.putExtra("code", resultCode);
        intent.putExtra(EXTRA_DATA, data);
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
        else context.startService(intent);
    }

    public static void stop(Context context) {
        context.stopService(new Intent(context, ScreenShareService.class));
    }

    /* ------------------------------------------------------------------ */
    /* Lifecycle                                                           */
    /* ------------------------------------------------------------------ */

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        // The foreground notification has to be up before anything else: a
        // service that touches the projection first is killed on Android 14.
        startForegroundCompat();
        if (capturing) return START_STICKY;

        int resultCode = intent == null ? 0 : intent.getIntExtra("code", 0);
        Intent data = intent == null ? null : (Intent) intent.getParcelableExtra(EXTRA_DATA);
        if (data == null) {
            // Restarted by the system after a kill: the capture grant cannot be
            // re-used, and only the person can hand out a new one.
            lastError = "محتاج توافق على إذن الشاشة من التطبيق تاني.";
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!begin(resultCode, data)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        capturing = false;
        sharing = false;
        try {
            if (reader != null) reader.close();
        } catch (Exception ignored) {
            /* already gone */
        }
        try {
            if (display != null) display.release();
        } catch (Exception ignored) {
            /* already gone */
        }
        try {
            if (projection != null) projection.stop();
        } catch (Exception ignored) {
            /* already gone */
        }
        reader = null;
        display = null;
        projection = null;
        if (thread != null) {
            thread.quitSafely();
            thread = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startForegroundCompat() {
        Notification note = notification("شاشة الموبايل بتتبعت للاستوديو");
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTIFICATION_ID, note);
        }
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Phone screen", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Keeps the phone screen shared with AI Agent Studio.");
        manager.createNotificationChannel(channel);
    }

    private Notification notification(String text) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        builder.setContentTitle("AI Agent Studio")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
                .setOngoing(true);
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openIntent = PendingIntent.getActivity(this, 1, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        builder.setContentIntent(openIntent);
        Intent stop = new Intent(this, ScreenShareService.class).setAction(ACTION_STOP);
        PendingIntent stopIntent = PendingIntent.getService(this, 2, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "إيقاف البث", stopIntent);
        return builder.build();
    }

    private void updateNotification(String text) {
        try {
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) manager.notify(NOTIFICATION_ID, notification(text));
        } catch (Exception ignored) {
            /* the notification is cosmetic */
        }
    }

    /* ------------------------------------------------------------------ */
    /* Capture                                                             */
    /* ------------------------------------------------------------------ */

    private boolean begin(int resultCode, Intent data) {
        try {
            MediaProjectionManager manager = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            if (manager == null) {
                lastError = "الجهاز مش بيدعم تصوير الشاشة.";
                return false;
            }
            projection = manager.getMediaProjection(resultCode, data);
            if (projection == null) {
                lastError = "إذن الشاشة مرفوض.";
                return false;
            }
            DisplayMetrics metrics = getResources().getDisplayMetrics();
            int realWidth = metrics.widthPixels;
            int realHeight = metrics.heightPixels;
            double scale = Math.min(1d, TARGET_WIDTH / (double) Math.max(1, realWidth));
            width = Math.max(2, (int) Math.round(realWidth * scale));
            height = Math.max(2, (int) Math.round(realHeight * scale));
            // JPEG needs even dimensions, and the encoder is happier with them.
            width -= width % 2;
            height -= height % 2;

            thread = new HandlerThread("aias-screen");
            thread.start();
            handler = new Handler(thread.getLooper());

            projection.registerCallback(new MediaProjection.Callback() {
                @Override
                public void onStop() {
                    // The person stopped the mirror from the system UI.
                    lastError = "البث اتوقف من النظام.";
                    stopSelf();
                }
            }, handler);

            reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
            reader.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
                @Override
                public void onImageAvailable(ImageReader source) {
                    onFrame(source);
                }
            }, handler);

            display = projection.createVirtualDisplay(
                    "aias-screen",
                    width,
                    height,
                    metrics.densityDpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    reader.getSurface(),
                    null,
                    handler);

            capturing = true;
            sharing = true;
            lastError = "";
            lastCaptureAt = 0;
            DeviceLinkService.record("screen share started · " + width + "×" + height);
            handler.post(heartbeat);
            updateNotification("شاشة الموبايل بتتبعت للاستوديو");
            return true;
        } catch (Exception e) {
            lastError = "مقدرتش أبدأ البث: " + e.getClass().getSimpleName();
            DeviceLinkService.record("! screen share failed: " + e.getClass().getSimpleName());
            capturing = false;
            sharing = false;
            return false;
        }
    }

    private void onFrame(ImageReader source) {
        if (!capturing) {
            try {
                source.acquireLatestImage().close();
            } catch (Exception ignored) {
                /* nothing arrived */
            }
            return;
        }
        long interval = viewers > 0 ? INTERVAL_WATCHED : INTERVAL_IDLE;
        long now = SystemClock.elapsedRealtime();
        Image image = null;
        try {
            image = source.acquireLatestImage();
            if (image == null) return;
            if (uploading || now - lastCaptureAt < interval) return;
            lastCaptureAt = now;
            byte[] jpeg = toJpeg(image);
            if (jpeg != null && jpeg.length > 0) {
                lastJpeg = jpeg;
                post(jpeg);
            }
        } catch (Exception e) {
            lastError = "إطار فشل: " + e.getClass().getSimpleName();
        } finally {
            if (image != null) {
                try {
                    image.close();
                } catch (Exception ignored) {
                    /* already closed */
                }
            }
        }
    }

    /** The RGBA buffer a virtual display hands back, as a JPEG the studio can draw. */
    private byte[] toJpeg(Image image) {
        Image.Plane plane = image.getPlanes()[0];
        ByteBuffer buffer = plane.getBuffer();
        int pixelStride = plane.getPixelStride();
        int rowStride = plane.getRowStride();
        int padded = rowStride / pixelStride;
        Bitmap raw = Bitmap.createBitmap(padded, image.getHeight(), Bitmap.Config.ARGB_8888);
        raw.copyPixelsFromBuffer(buffer);
        Bitmap frame = raw;
        if (padded != image.getWidth()) {
            // The row stride is padded to the GPU's alignment; cut it back to the
            // real width or the picture arrives sheared.
            frame = Bitmap.createBitmap(raw, 0, 0, image.getWidth(), image.getHeight());
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        frame.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out);
        if (frame != raw) frame.recycle();
        raw.recycle();
        return out.toByteArray();
    }

    private void post(byte[] jpeg) {
        String token = DeviceLinkService.token(this);
        if (token.isEmpty()) {
            lastError = "الموبايل مش مربوط، فمفيش مكان أبعت له الشاشة.";
            stopSelf();
            return;
        }
        String encoded = Base64.encodeToString(jpeg, Base64.NO_WRAP);
        if (encoded.length() > MAX_BASE64) return;
        uploading = true;
        lastPostAt = SystemClock.elapsedRealtime();
        HttpURLConnection connection = null;
        try {
            JSONObject body = new JSONObject();
            body.put("d", encoded);
            body.put("w", width);
            body.put("h", height);
            connection = (HttpURLConnection) new URL(DeviceLinkService.origin() + "api/device/frames").openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(15_000);
            connection.setReadTimeout(20_000);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setDoOutput(true);
            OutputStream out = connection.getOutputStream();
            try {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
                out.flush();
            } finally {
                out.close();
            }
            int code = connection.getResponseCode();
            if (code == 401) {
                lastError = "الربط انتهى. اربط الموبايل تاني.";
                DeviceLinkService.record("! screen share: unpaired");
                stopSelf();
                return;
            }
            if (code != 200) {
                lastError = "السيرفر رفض الإطار (HTTP " + code + ")";
                return;
            }
            BufferedReader readerIn = new BufferedReader(new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder raw = new StringBuilder();
            String line;
            while ((line = readerIn.readLine()) != null) raw.append(line);
            JSONObject answer = new JSONObject(raw.toString());
            viewers = answer.optInt("viewers", 0);
            framesSent += 1;
            lastFrameAt = System.currentTimeMillis();
            lastError = "";
            if (framesSent % 20 == 1) {
                updateNotification(viewers > 0
                        ? "شاشة الموبايل بتتبعت · في " + viewers + " شاشة بتتفرج"
                        : "شاشة الموبايل شغالة · مفيش حد بيتفرج دلوقتي");
            }
        } catch (Exception e) {
            lastError = "مش قادر أوصل للسيرفر: " + e.getClass().getSimpleName();
        } finally {
            uploading = false;
            if (connection != null) connection.disconnect();
        }
    }
}
