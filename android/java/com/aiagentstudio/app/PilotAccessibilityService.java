package com.aiagentstudio.app;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.Intent;
import android.annotation.TargetApi;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.Path;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.concurrent.Executor;

/**
 * Optional AccessibilityService backing the Screen Pilot's "Auto control" mode
 * inside the Android WebView app. Gestures and global actions only run when the
 * user has explicitly enabled this service and started a pilot run.
 */
public class PilotAccessibilityService extends AccessibilityService {
    private static volatile PilotAccessibilityService instance;
    private static final int MAX_FRAME_DIM = 768;
    private static final int JPEG_QUALITY = 72;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Executor screenshotExecutor = new Executor() {
        @Override
        public void execute(Runnable command) {
            main.post(command);
        }
    };

    public static boolean isConnected() {
        return instance != null;
    }

    public static boolean canTakeScreenshot() {
        return Build.VERSION.SDK_INT >= 30 && instance != null;
    }

    /** Ask the enabled service for one frame; frames arrive via PilotBridge.emitFrame. */
    public static boolean requestFrame() {
        final PilotAccessibilityService service = instance;
        if (service == null || Build.VERSION.SDK_INT < 30) return false;
        try {
            service.captureFrame();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** Execute a normalized pilot action whose coordinates use 0..1000 space. */
    public static String execute(JSONObject action) {
        final PilotAccessibilityService service = instance;
        if (service == null) return result(false, "Accessibility service is off");
        if (action == null) return result(false, "Empty action");
        try {
            String type = action.optString("type", "");
            if ("done".equals(type) || "wait".equals(type)) return result(true, null);
            if ("back".equals(type)) return service.global(GLOBAL_ACTION_BACK, "back");
            if ("home".equals(type)) return service.global(GLOBAL_ACTION_HOME, "home");
            if ("recents".equals(type)) return service.global(GLOBAL_ACTION_RECENTS, "recents");
            if ("tap".equals(type)) {
                float x = (float) action.optDouble("x", -1);
                float y = (float) action.optDouble("y", -1);
                if (x < 0 || y < 0 || x > 1000 || y > 1000) return result(false, "Invalid tap coordinates");
                return service.tap(x, y);
            }
            if ("swipe".equals(type)) {
                float x = (float) action.optDouble("x", -1);
                float y = (float) action.optDouble("y", -1);
                float x2 = (float) action.optDouble("x2", -1);
                float y2 = (float) action.optDouble("y2", -1);
                if (x < 0 || y < 0 || x2 < 0 || y2 < 0 || x > 1000 || y > 1000 || x2 > 1000 || y2 > 1000) {
                    return result(false, "Invalid swipe coordinates");
                }
                return service.swipe(x, y, x2, y2);
            }
            if ("type".equals(type)) {
                String text = action.optString("text", "");
                if (text.isEmpty()) return result(false, "Empty text");
                return service.typeText(text);
            }
            return result(false, "Unsupported action: " + type);
        } catch (Exception e) {
            return result(false, e.getClass().getSimpleName());
        }
    }

    private static String result(boolean ok, String error) {
        try {
            JSONObject out = new JSONObject();
            out.put("ok", ok);
            if (error != null) out.put("error", error);
            return out.toString();
        } catch (JSONException e) {
            return "{\"ok\":false}";
        }
    }

    @Override
    public void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
    }

    @Override
    public boolean onUnbind(Intent intent) {
        instance = null;
        return super.onUnbind(intent);
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        /* Events are not needed for frame-driven control. */
    }

    @Override
    public void onInterrupt() {
        /* No long-running feedback to interrupt. */
    }

    private String global(int action, String name) {
        boolean ok = performGlobalAction(action);
        return result(ok, ok ? null : "Global action failed: " + name);
    }

    private float[] toPixels(float x, float y) {
        android.util.DisplayMetrics metrics = getResources().getDisplayMetrics();
        return new float[] {
            Math.max(0f, Math.min(metrics.widthPixels, x / 1000f * metrics.widthPixels)),
            Math.max(0f, Math.min(metrics.heightPixels, y / 1000f * metrics.heightPixels))
        };
    }

    private String tap(float x, float y) {
        float[] p = toPixels(x, y);
        Path path = new Path();
        path.moveTo(p[0], p[1]);
        GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(path, 0, 90);
        GestureDescription gesture = new GestureDescription.Builder().addStroke(stroke).build();
        boolean ok = dispatchGesture(gesture, null, main);
        return result(ok, ok ? null : "Tap dispatch failed");
    }

    private String swipe(float x, float y, float x2, float y2) {
        float[] start = toPixels(x, y);
        float[] end = toPixels(x2, y2);
        Path path = new Path();
        path.moveTo(start[0], start[1]);
        path.lineTo(end[0], end[1]);
        GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(path, 0, 420);
        GestureDescription gesture = new GestureDescription.Builder().addStroke(stroke).build();
        boolean ok = dispatchGesture(gesture, null, main);
        return result(ok, ok ? null : "Swipe dispatch failed");
    }

    private String typeText(String text) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return result(false, "No active window");
        try {
            AccessibilityNodeInfo focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (focused == null) focused = root.findFocus(AccessibilityNodeInfo.FOCUS_ACCESSIBILITY);
            if (focused == null) return result(false, "No focused input field");
            Bundle args = new Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
            boolean ok = focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
            return result(ok, ok ? null : "Text field rejected input");
        } finally {
            root.recycle();
        }
    }

    @TargetApi(30)
    private void captureFrame() {
        takeScreenshot(screenshotExecutor, new TakeScreenshotCallback() {
            @Override
            public void onSuccess(ScreenshotResult screenshot) {
                Bitmap hardware = null;
                Bitmap scaled = null;
                try {
                    hardware = Bitmap.wrapHardwareBuffer(
                            screenshot.getHardwareBuffer(),
                            ColorSpace.get(ColorSpace.Named.SRGB));
                    if (hardware == null) {
                        PilotBridge.emitFrame(null, 0, 0);
                        return;
                    }
                    int w = hardware.getWidth();
                    int h = hardware.getHeight();
                    float ratio = Math.min(1f, (float) MAX_FRAME_DIM / Math.max(w, h));
                    int outW = Math.max(1, Math.round(w * ratio));
                    int outH = Math.max(1, Math.round(h * ratio));
                    scaled = Bitmap.createScaledBitmap(hardware, outW, outH, true);
                    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                    scaled.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, bytes);
                    String dataUrl = "data:image/jpeg;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
                    PilotBridge.emitFrame(dataUrl, w, h);
                } catch (Exception ignored) {
                    PilotBridge.emitFrame(null, 0, 0);
                } finally {
                    if (scaled != null) scaled.recycle();
                    if (hardware != null) hardware.recycle();
                    screenshot.getHardwareBuffer().close();
                }
            }

            @Override
            public void onFailure(int errorCode) {
                PilotBridge.emitFrame(null, 0, 0);
            }
        });
    }
}
