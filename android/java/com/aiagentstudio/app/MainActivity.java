package com.aiagentstudio.app;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Native shell for AI Agent Studio.
 *
 * The app is not a browser tab: it has its own home, a live view of this phone's
 * screen, a log of every action the AI takes, and its settings. The site is one
 * tab of five, kept so the web UI and the JS bridge still work exactly as before.
 *
 * Look and feel follows the site: dark surfaces, one sage accent, RTL Arabic
 * first, hairlines instead of shadows, no gradients.
 */
public class MainActivity extends Activity implements DeviceLinkService.Listener {
    private static final String OFFLINE_URL = "file:///android_asset/offline.html";
    private static final int FILE_CHOOSER_REQUEST = 1001;

    private static final int BG = 0xFF080B12;
    private static final int SURFACE = 0xFF121821;
    private static final int SURFACE_2 = 0xFF18202B;
    private static final int LINE = 0xFF24303D;
    private static final int FG = 0xFFE9EEF5;
    private static final int MUTED = 0xFF8B9AAC;
    private static final int ACCENT = 0xFF58C1A0;
    private static final int DANGER = 0xFFE0625D;

    private WebView webView;
    private ValueCallback<Uri[]> pendingFileCallback;
    private boolean showingOffline = false;
    /** Set once the second address has been tried, so a failure there shows the offline page. */
    private boolean triedFallback = false;

    private FrameLayout content;
    private View homeView;
    private View screenView;
    private View logView;
    private View settingsView;
    private ImageView liveShot;
    private TextView liveHint;
    private TextView logText;
    private ScrollView logScroll;
    private TextView statusPill;
    private TextView homeBody;
    private LinearLayout pairRow;
    private EditText codeInput;
    private TextView accessState;
    private final List<TextView> navItems = new ArrayList<TextView>();

    private static final int VOICE_MIC_REQUEST = 2002;
    /** The system's own "start capturing your screen" dialog. */
    private static final int SCREEN_CAPTURE_REQUEST = 3003;
    private static final String JS_SEND = "(function(t){var a=document.querySelector('textarea');if(!a)return 'no-input';var d=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value');d.set.call(a,t);a.dispatchEvent(new Event('input',{bubbles:true}));setTimeout(function(){var b=document.querySelector('.composer .send-btn');if(b)b.click();},180);return 'sent';})";
    private static final String JS_LAST_REPLY = "(function(){var n=document.querySelectorAll('.assistant-bubble');if(!n.length)return '';var t=n[n.length-1].innerText||'';return t.length>900?t.slice(0,900):t;})()";
    private View voiceView;
    private TextView voiceStateLabel;
    private TextView voiceHeard;
    private TextView voiceReply;
    private Button voiceMicButton;
    private Button voiceHandsFreeButton;
    private VoiceController voice;
    private boolean voiceBusy;
    private String lastSpokenReply = "";
    private int replyPolls = 0;

    private final Handler ui = new Handler(Looper.getMainLooper());
    /** Off by default: the phone only streams its screen while the user turns this on. */
    private static final String PREFS = "aias";
    private static final String PREF_LIVE_VIEW = "live_view_on";
    private boolean liveViewOn = false;
    private TextView liveToggleLabel;
    /** The card that turns the phone's screen into a stream the studio can watch. */
    private TextView shareBody;
    private Button shareButton;
    private final Runnable frameTicker = new Runnable() {
        @Override
        public void run() {
            // A live view is a feature the user switches on, never a side effect of
            // a screenshot: while it is off, or while a one-shot capture is waiting
            // for its frame, this ticker does nothing at all.
            if (liveViewOn
                    && screenView != null && screenView.getVisibility() == View.VISIBLE
                    && !PilotAccessibilityService.isCapturingFrame()) {
                PilotAccessibilityService.setFrameSink(new PilotAccessibilityService.FrameSink() {
                    @Override
                    public void onFrame(String base64Jpeg) {
                        showFrame(base64Jpeg);
                    }
                });
                PilotAccessibilityService.requestFrame();
            }
            if (screenView != null && screenView.getVisibility() == View.VISIBLE) renderShareState();
            ui.postDelayed(this, 1200);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        window.setStatusBarColor(BG);
        window.setNavigationBarColor(BG);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        setContentView(root);

        root.addView(header());

        content = new FrameLayout(this);
        content.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        root.addView(content);

        buildWebView();
        homeView = buildHome();
        screenView = buildScreen();
        logView = buildLog();
        settingsView = buildSettings();
        voiceView = buildVoice();
        content.addView(webView);
        content.addView(homeView);
        content.addView(screenView);
        content.addView(logView);
        content.addView(settingsView);
        content.addView(voiceView);

        root.addView(bottomNav());
        show("home");

        DeviceLinkService.setListener(this);
        if (DeviceLinkService.paired(this)) DeviceLinkService.start(this);
        renderLinkState(DeviceLinkService.status(), DeviceLinkService.deviceId(), DeviceLinkService.message());
    }

    /* ------------------------------------------------------------------ */
    /* Chrome                                                              */
    /* ------------------------------------------------------------------ */

    private View header() {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(18), dp(16), dp(18), dp(10));
        bar.setBackgroundColor(BG);

        TextView title = new TextView(this);
        title.setText("AI Agent Studio");
        title.setTextColor(FG);
        title.setTextSize(19);
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        bar.addView(title, titleParams);

        statusPill = new TextView(this);
        statusPill.setTextSize(12);
        statusPill.setPadding(dp(10), dp(4), dp(10), dp(4));
        statusPill.setTextColor(MUTED);
        statusPill.setBackground(round(SURFACE_2, LINE, 999));
        bar.addView(statusPill);
        return bar;
    }

    private View bottomNav() {
        LinearLayout nav = new LinearLayout(this);
        nav.setOrientation(LinearLayout.HORIZONTAL);
        nav.setBackgroundColor(SURFACE);
        nav.setPadding(dp(6), dp(6), dp(6), dp(8));
        String[][] items = {
                { "home", "الرئيسية" },
                { "screen", "الشاشة" },
                { "voice", "الصوت" },
                { "log", "النشاط" },
                { "settings", "الإعدادات" },
                { "site", "الموقع" },
        };
        for (String[] item : items) {
            final String key = item[0];
            TextView button = new TextView(this);
            button.setText(item[1]);
            button.setTextSize(12.5f);
            button.setGravity(Gravity.CENTER);
            button.setPadding(0, dp(9), 0, dp(9));
            button.setTextColor(MUTED);
            button.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    show(key);
                }
            });
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            nav.addView(button, params);
            navItems.add(button);
        }
        return nav;
    }

    private void show(String key) {
        homeView.setVisibility("home".equals(key) ? View.VISIBLE : View.GONE);
        screenView.setVisibility("screen".equals(key) ? View.VISIBLE : View.GONE);
        logView.setVisibility("log".equals(key) ? View.VISIBLE : View.GONE);
        voiceView.setVisibility("voice".equals(key) ? View.VISIBLE : View.GONE);
        settingsView.setVisibility("settings".equals(key) ? View.VISIBLE : View.GONE);
        webView.setVisibility("site".equals(key) ? View.VISIBLE : View.GONE);
        String[] order = { "home", "screen", "voice", "log", "settings", "site" };
        for (int i = 0; i < navItems.size() && i < order.length; i++) {
            boolean active = order[i].equals(key);
            navItems.get(i).setTextColor(active ? ACCENT : MUTED);
            navItems.get(i).setTypeface(Typeface.create("sans-serif-medium", active ? Typeface.BOLD : Typeface.NORMAL));
        }
        if ("home".equals(key)) renderLinkState(DeviceLinkService.status(), DeviceLinkService.deviceId(), DeviceLinkService.message());
        if ("settings".equals(key)) renderAccessState();
        if ("log".equals(key)) renderLog();
        if ("voice".equals(key)) renderVoiceState("idle");
        if ("screen".equals(key)) {
            ui.removeCallbacks(frameTicker);
            ui.post(frameTicker);
        }
    }

    /* ------------------------------------------------------------------ */
    /* Screens                                                             */
    /* ------------------------------------------------------------------ */

    private View buildHome() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BG);
        LinearLayout column = column();
        scroll.addView(column);

        LinearLayout statusCard = card();
        TextView heading = label("ربط الموبايل", 16, FG);
        heading.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        statusCard.addView(heading);
        homeBody = label("", 13, MUTED);
        homeBody.setPadding(0, dp(6), 0, dp(12));
        statusCard.addView(homeBody);

        pairRow = new LinearLayout(this);
        pairRow.setOrientation(LinearLayout.HORIZONTAL);
        pairRow.setGravity(Gravity.CENTER_VERTICAL);
        codeInput = new EditText(this);
        codeInput.setHint("123456");
        codeInput.setTextSize(16);
        codeInput.setGravity(Gravity.CENTER);
        codeInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        codeInput.setTextColor(FG);
        codeInput.setHintTextColor(MUTED);
        codeInput.setBackground(round(SURFACE_2, LINE, 12));
        codeInput.setPadding(dp(12), dp(8), dp(12), dp(8));
        codeInput.setLayoutDirection(View.LAYOUT_DIRECTION_LTR);
        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        pairRow.addView(codeInput, inputParams);

        Button pair = primaryButton("ربط");
        pair.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                pairDevice();
            }
        });
        LinearLayout.LayoutParams pairParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        pairParams.leftMargin = dp(8);
        pairRow.addView(pair, pairParams);
        statusCard.addView(pairRow);
        column.addView(statusCard);

        LinearLayout accessCard = card();
        TextView accessTitle = label("صلاحية الوصول", 15, FG);
        accessTitle.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        accessCard.addView(accessTitle);
        accessState = label("", 13, MUTED);
        accessState.setPadding(0, dp(6), 0, dp(10));
        accessCard.addView(accessState);
        Button openAccess = secondaryButton("افتح إعدادات إمكانية الوصول");
        openAccess.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                try {
                    startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
                } catch (Exception ignored) {
                    /* settings unavailable */
                }
            }
        });
        accessCard.addView(openAccess);
        column.addView(accessCard);

        LinearLayout noteCard = card();
        noteCard.addView(label("إيه اللي الوكيل يقدر يعمله", 15, FG));
        TextView note = label(
                "يفتح تطبيق بالاسم، يدوس، يكتب، يعمل سكرول، يرجع أو يروح للرئيسية، ياخد سكرين شوت، يقرا نص الشاشة، ويشوف الصور والملفات.\n\n"
                        + "اللي ميقدرش: يقرا بيانات جوه تطبيق تاني (كلمات سر أو قواعد بيانات)، أو يعمل حاجة محتاجة روت، أو يصوّر شاشات التطبيقات اللي بتمنع التصوير.",
                12.5f, MUTED);
        note.setPadding(0, dp(6), 0, 0);
        note.setLineSpacing(dp(3), 1f);
        noteCard.addView(note);
        column.addView(noteCard);
        return scroll;
    }


    /* ------------------------------------------------------------------ */
    /* Voice                                                               */
    /* ------------------------------------------------------------------ */

    private View buildVoice() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BG);
        LinearLayout column = column();
        scroll.addView(column);

        LinearLayout head = card();
        voiceStateLabel = label("\u062c\u0627\u0647\u0632", 15, ACCENT);
        voiceStateLabel.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        head.addView(voiceStateLabel);
        TextView hint = label("\u0627\u0636\u063a\u0637 \u0648\u0627\u062a\u0643\u0644\u0645 \u0628\u0627\u0644\u0639\u0631\u0628\u064a. \u0627\u0644\u0643\u0644\u0627\u0645 \u0628\u064a\u062a\u062d\u0648\u0651\u0644 \u0646\u0635 \u0648\u0627\u0644\u0648\u0643\u064a\u0644 \u0628\u064a\u0634\u062a\u063a\u0644\u060c \u0648\u0627\u0644\u0631\u062f \u0628\u064a\u062a\u0642\u0631\u0627 \u0628\u0635\u0648\u062a. \u0644\u0648 \u0627\u062a\u0643\u0644\u0645\u062a \u0648\u0647\u0648 \u0628\u064a\u062a\u0643\u0644\u0645\u060c \u0628\u064a\u0633\u0643\u062a \u0648\u064a\u0633\u0645\u0639.", 12.5f, MUTED);
        hint.setPadding(0, dp(6), 0, dp(12));
        head.addView(hint);

        voiceMicButton = primaryButton("\u0627\u0636\u063a\u0637 \u0648\u0627\u062a\u0643\u0644\u0645");
        voiceMicButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                startVoiceListening(false);
            }
        });
        head.addView(voiceMicButton);

        voiceHandsFreeButton = secondaryButton("\u0648\u0636\u0639 \u0627\u0644\u064a\u062f\u064a\u0646 \u0627\u0644\u062d\u0631\u0651\u0629");
        LinearLayout.LayoutParams hs = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hs.topMargin = dp(8);
        voiceHandsFreeButton.setLayoutParams(hs);
        voiceHandsFreeButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ensureMicThen(new Runnable() {
                    @Override
                    public void run() {
                        if (voice == null) voice = new VoiceController(MainActivity.this, voiceListener);
                        voice.toggleHandsFree();
                        renderVoiceState(voice.isHandsFree() ? "listening" : "idle");
                    }
                });
            }
        });
        head.addView(voiceHandsFreeButton);
        column.addView(head);

        LinearLayout heardCard = card();
        heardCard.addView(label("\u0627\u0644\u0644\u064a \u0633\u0645\u0639\u062a\u0647", 14, FG));
        voiceHeard = label("\u2014", 13, MUTED);
        voiceHeard.setPadding(0, dp(6), 0, 0);
        voiceHeard.setTextIsSelectable(true);
        heardCard.addView(voiceHeard);
        column.addView(heardCard);

        LinearLayout replyCard = card();
        replyCard.addView(label("\u0627\u0644\u0631\u062f \u0628\u0627\u0644\u0635\u0648\u062a", 14, FG));
        voiceReply = label("\u2014", 13, MUTED);
        voiceReply.setPadding(0, dp(6), 0, dp(8));
        voiceReply.setTextIsSelectable(true);
        replyCard.addView(voiceReply);
        Button speakTest = secondaryButton("\u0627\u0633\u0645\u0639 \u0622\u062e\u0631 \u0631\u062f \u062a\u0627\u0646\u064a");
        speakTest.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String text = voiceReply.getText() == null ? "" : voiceReply.getText().toString();
                if (text.trim().isEmpty() || "\u2014".equals(text.trim())) {
                    toast("\u0645\u0641\u064a\u0634 \u0631\u062f \u0644\u0633\u0651\u0629");
                    return;
                }
                ensureVoice();
                voice.speak(text);
            }
        });
        replyCard.addView(speakTest);
        column.addView(replyCard);
        return scroll;
    }

    private final VoiceController.Listener voiceListener = new VoiceController.Listener() {
        @Override
        public void onState(final String state) {
            ui.post(new Runnable() {
                @Override
                public void run() {
                    renderVoiceState(state);
                }
            });
        }

        @Override
        public void onPartial(final String text) {
            ui.post(new Runnable() {
                @Override
                public void run() {
                    if (voiceHeard != null) voiceHeard.setText(text);
                }
            });
        }

        @Override
        public void onFinal(final String text) {
            ui.post(new Runnable() {
                @Override
                public void run() {
                    if (voiceHeard != null) voiceHeard.setText(text);
                    renderVoiceState("thinking");
                    sendVoiceToChat(text);
                }
            });
        }

        @Override
        public void onError(final String message) {
            ui.post(new Runnable() {
                @Override
                public void run() {
                    toast(message);
                }
            });
        }

        @Override
        public void onSpeakDone() {
            ui.post(new Runnable() {
                @Override
                public void run() {
                    renderVoiceState(voice != null && voice.isHandsFree() ? "listening" : "idle");
                }
            });
        }
    };

    private void ensureVoice() {
        if (voice == null) voice = new VoiceController(this, voiceListener);
    }

    private void ensureMicThen(Runnable then) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            then.run();
            return;
        }
        requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, VOICE_MIC_REQUEST);
        pendingVoiceAction = then;
    }

    private Runnable pendingVoiceAction;

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != VOICE_MIC_REQUEST) return;
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        Runnable action = pendingVoiceAction;
        pendingVoiceAction = null;
        if (!granted) {
            toast("\u0645\u0646 \u063a\u064a\u0631 \u0625\u0630\u0646 \u0627\u0644\u0645\u0627\u064a\u0643 \u0645\u0641\u064a\u0634 \u0635\u0648\u062a");
            return;
        }
        if (action != null) action.run();
    }

    private void startVoiceListening(final boolean handsFree) {
        ensureMicThen(new Runnable() {
            @Override
            public void run() {
                ensureVoice();
                if (voice.isSpeaking()) {
                    // Talking over the reply: cut it and listen.
                    voice.stopSpeaking();
                }
                voice.startListening(handsFree);
            }
        });
    }

    private void renderVoiceState(String state) {
        if (voiceStateLabel == null) return;
        String text;
        int color;
        if ("listening".equals(state)) {
            text = "\u0628\u0633\u0645\u0639\u0643";
            color = ACCENT;
        } else if ("thinking".equals(state)) {
            text = "\u0628\u064a\u0646\u0641\u0651\u0630";
            color = FG;
        } else if ("speaking".equals(state)) {
            text = "\u0628\u064a\u0631\u062f \u0628\u0635\u0648\u062a \u2014 \u0627\u062a\u0643\u0644\u0645 \u0648\u0647\u0648 \u0647\u064a\u0633\u0643\u062a";
            color = ACCENT;
        } else {
            text = "\u062c\u0627\u0647\u0632";
            color = MUTED;
        }
        voiceStateLabel.setText(text);
        voiceStateLabel.setTextColor(color);
        if (voiceMicButton != null) {
            voiceMicButton.setText("listening".equals(state) ? "\u0628\u0633\u0645\u0639\u2026 \u062f\u0648\u0633 \u0644\u0644\u0625\u0646\u0647\u0627\u0621" : "\u0627\u0636\u063a\u0637 \u0648\u0627\u062a\u0643\u0644\u0645");
        }
    }

    /** Hands the recognised instruction to the web chat and speaks the answer that comes back. */
    private void sendVoiceToChat(final String text) {
        if (voiceBusy) return;
        voiceBusy = true;
        replyPolls = 0;
        show("site");
        String quoted = quoteJs(text);
        webView.evaluateJavascript(JS_SEND + "(" + quoted + ")", null);
        pollForReply();
    }

    private void pollForReply() {
        ui.postDelayed(new Runnable() {
            @Override
            public void run() {
                webView.evaluateJavascript(JS_LAST_REPLY, new ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        String reply = unquoteJs(value);
                        if (reply != null && reply.trim().length() > 2 && !reply.equals(lastSpokenReply) && !reply.startsWith("Rate limit") ) {
                            lastSpokenReply = reply;
                            voiceBusy = false;
                            if (voiceReply != null) voiceReply.setText(reply);
                            ensureVoice();
                            voice.speak(reply);
                            return;
                        }
                        if (replyPolls++ < 40) {
                            pollForReply();
                        } else {
                            voiceBusy = false;
                        }
                    }
                });
            }
        }, 1200);
    }

    private static String quoteJs(String text) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.append('"').toString();
    }

    private static String unquoteJs(String raw) {
        if (raw == null || "null".equals(raw)) return null;
        String s = raw;
        if (s.startsWith("\"") && s.endsWith("\"") && s.length() >= 2) s = s.substring(1, s.length() - 1);
        return s.replace("\\n", "\n").replace("\\\"", "\"").replace("\\\\", "\\");
    }

    private View buildScreen() {
        LinearLayout column = column();
        column.setBackgroundColor(BG);
        liveViewOn = getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(PREF_LIVE_VIEW, false);
        Button toggle = new Button(this);
        toggle.setAllCaps(false);
        toggle.setTextSize(14f);
        toggle.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                liveViewOn = !liveViewOn;
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean(PREF_LIVE_VIEW, liveViewOn).apply();
                renderLiveToggle();
            }
        });
        liveToggleLabel = toggle;
        column.addView(toggle, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        liveShot = new ImageView(this);
        liveShot.setAdjustViewBounds(true);
        liveShot.setScaleType(ImageView.ScaleType.FIT_CENTER);
        liveShot.setBackgroundColor(0xFF070A0E);
        LinearLayout.LayoutParams shotParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);
        column.addView(liveShot, shotParams);
        liveHint = label("بانتظار أول إطار…", 12.5f, MUTED);
        liveHint.setGravity(Gravity.CENTER);
        liveHint.setPadding(0, dp(10), 0, dp(10));
        column.addView(liveHint);

        // The stream the studio watches. The local preview above is this phone
        // looking at itself; this card is the same screen going to the AI.
        LinearLayout shareCard = card();
        shareCard.addView(label("شاشة الموبايل للاستوديو", 15, FG));
        shareBody = label(
                "لما تشغّلها، الاستوديو يشوف شاشة الموبايل لحظة بلحظة في لوحة الشاشة المباشرة. أندرويد هيسألك مرة واحدة تسمح بالتصوير، وبعدها البث يفضل شغال في الخلفية من غير ما تسيب التطبيق مفتوح.",
                12.5f, MUTED);
        shareBody.setPadding(0, dp(6), 0, dp(10));
        shareCard.addView(shareBody);
        shareButton = primaryButton("تشغيل بث الشاشة");
        shareButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (ScreenShareService.isSharing()) {
                    ScreenShareService.stop(MainActivity.this);
                    toast("البث اتوقف");
                    ui.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            renderShareState();
                        }
                    }, 300);
                    return;
                }
                requestScreenShare();
            }
        });
        shareCard.addView(shareButton);
        column.addView(shareCard);
        renderLiveToggle();
        renderShareState();
        return column;
    }

    /** The switch and the sentence that says what it does, in the user's language. */
    private void renderLiveToggle() {
        if (liveToggleLabel == null) return;
        liveToggleLabel.setText(liveViewOn ? "البث المباشر للشاشة: شغّال (اضغط للإيقاف)" : "البث المباشر للشاشة: مقفول (اضغط للتشغيل)");
        liveToggleLabel.setTextColor(liveViewOn ? ACCENT : MUTED);
        if (liveHint != null && !liveViewOn) {
            liveHint.setText("البث المباشر مقفول. الأداة بتاخد صورة واحدة بس ومش بتفتح بث. شغّله من هنا لو عايز تشوف الشاشة باستمرار.");
        }
    }

    /**
     * Ask Android for the one consent the screen stream needs.
     *
     * The dialog belongs to the system, not to us: it names the app, it can be
     * refused, and it is granted per capture session. That is the honest shape
     * for something that can see every password on the phone.
     */
    private void requestScreenShare() {
        try {
            MediaProjectionManager manager = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            if (manager == null) {
                toast("الجهاز مش بيدعم تصوير الشاشة");
                return;
            }
            startActivityForResult(manager.createScreenCaptureIntent(), SCREEN_CAPTURE_REQUEST);
        } catch (Exception e) {
            toast("مقدرتش أطلب إذن الشاشة: " + e.getClass().getSimpleName());
        }
    }

    /** One sentence the person can act on: sending, waiting for viewers, or off. */
    private void renderShareState() {
        if (shareButton == null || shareBody == null) return;
        boolean on = ScreenShareService.isSharing();
        shareButton.setText(on ? "إيقاف بث الشاشة" : "تشغيل بث الشاشة");
        shareButton.setTextColor(on ? DANGER : ACCENT);
        if (!on) {
            String why = ScreenShareService.lastError();
            shareBody.setText(why == null || why.isEmpty()
                    ? "لما تشغّلها، الاستوديو يشوف شاشة الموبايل لحظة بلحظة في لوحة الشاشة المباشرة. أندرويد هيسألك مرة واحدة تسمح بالتصوير، وبعدها البث يفضل شغال في الخلفية."
                    : "آخر محاولة: " + why);
            shareBody.setTextColor(MUTED);
            return;
        }
        int viewers = ScreenShareService.viewers();
        int frames = ScreenShareService.framesSent();
        shareBody.setTextColor(ACCENT);
        shareBody.setText(viewers > 0
                ? "شغّال · " + frames + " إطار اتبعتوا · في " + viewers + " شاشة بتتفرج دلوقتي"
                : "شغّال · " + frames + " إطار اتبعتوا · محدش بيتفرج دلوقتي (البث بيهدي لوحده لحد ما حد يفتح)");
    }

    private View buildLog() {        LinearLayout column = column();
        logScroll = new ScrollView(this);
        logScroll.setBackgroundColor(BG);
        logText = label("", 12.5f, FG);
        logText.setTypeface(Typeface.MONOSPACE);
        logText.setLineSpacing(dp(4), 1f);
        logText.setTextIsSelectable(true);
        logScroll.addView(logText);
        column.addView(logScroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        return column;
    }

    private View buildSettings() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(BG);
        LinearLayout column = column();
        scroll.addView(column);

        LinearLayout linkCard = card();
        linkCard.addView(label("الوصلة", 15, FG));
        TextView linkBody = label(
                "الوصلة بتشتغل طول ما التطبيق مفتوح أو في الخلفية بخدمة مستمرة. لو أندرويد قفل التطبيق من مدير البطارية، الوصلة بترجع لوحدها أول ما تفتحه.",
                12.5f, MUTED);
        linkBody.setPadding(0, dp(6), 0, dp(10));
        linkCard.addView(linkBody);
        Button unpair = secondaryButton("إلغاء الربط");
        unpair.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                DeviceLinkService.unpair(MainActivity.this);
                renderLinkState("idle", "", "");
                toast("تم إلغاء الربط");
            }
        });
        linkCard.addView(unpair);
        column.addView(linkCard);

        LinearLayout aboutCard = card();
        aboutCard.addView(label("عن التطبيق", 15, FG));
        TextView about = label("AI Agent Studio\nالإصدار 1.2.0\nاسم الحزمة com.aiagentstudio.app", 12.5f, MUTED);
        about.setPadding(0, dp(6), 0, 0);
        aboutCard.addView(about);
        column.addView(aboutCard);

        LinearLayout updateCard = card();
        updateCard.addView(label("تحديث التطبيق", 15, FG));
        TextView updateBody = label(
                "آخر نسخة APK بتتبني من الفرع الرئيسي على GitHub. نزّلها وثبّتها فوق النسخة الحالية.",
                12.5f, MUTED);
        updateBody.setPadding(0, dp(6), 0, dp(10));
        updateCard.addView(updateBody);
        Button downloadApk = secondaryButton("تنزيل آخر نسخة APK");
        downloadApk.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                openExternal("https://github.com/yassinhany2004/ai-agent-studio/releases/latest/download/ai-agent-studio.apk");
            }
        });
        updateCard.addView(downloadApk);
        column.addView(updateCard);
        return scroll;
    }

    /* ------------------------------------------------------------------ */
    /* Pairing and state                                                   */
    /* ------------------------------------------------------------------ */

    private void pairDevice() {
        final String code = codeInput.getText() == null ? "" : codeInput.getText().toString().trim();
        final String cleaned = code.toUpperCase().replaceAll("[\\s-]+", "");
        if (!cleaned.matches("\\d{6}") && !cleaned.matches("[A-Z0-9]{8}")) {
            toast("اكتب الكود اللي على الموقع: ٦ أرقام");
            return;
        }
        codeInput.setEnabled(false);
        new Thread(new Runnable() {
            @Override
            public void run() {
                final String error = DeviceLinkService.pairBlocking(MainActivity.this, code, "My phone");
                ui.post(new Runnable() {
                    @Override
                    public void run() {
                        codeInput.setEnabled(true);
                        if (error != null) {
                            toast(error);
                            return;
                        }
                        codeInput.setText("");
                        toast("تم الربط");
                        DeviceLinkService.start(MainActivity.this);
                        renderLinkState(DeviceLinkService.status(), DeviceLinkService.deviceId(), "");
                    }
                });
            }
        }).start();
    }

    private void renderLinkState(String status, String deviceId, String message) {
        boolean paired = DeviceLinkService.paired(this);
        String text;
        int color;
        if (!paired) {
            text = "مش مربوط";
            color = MUTED;
        } else if ("connected".equals(status)) {
            text = "متصل";
            color = ACCENT;
        } else if ("error".equals(status)) {
            text = "محتاج ربط";
            color = DANGER;
        } else {
            text = "بيعيد الاتصال";
            color = MUTED;
        }
        statusPill.setText(text);
        statusPill.setTextColor(color);
        statusPill.setBackground(round(SURFACE_2, color, 999));
        if (homeBody != null) {
            homeBody.setText(paired
                    ? "الموبايل مربوط" + (deviceId.isEmpty() ? "" : " · " + deviceId) + (message == null || message.isEmpty() ? "" : "\n" + message)
                    : "افتح الإعدادات على الموقع ← الأجهزة ← كود ربط جديد، واكتب الست أرقام هنا مرة واحدة. بعد كده مش هتحتاج كود تاني.");
        }
        if (pairRow != null) pairRow.setVisibility(paired ? View.GONE : View.VISIBLE);
        renderAccessState();
    }

    private void renderAccessState() {
        if (accessState == null) return;
        boolean on = PilotAccessibilityService.isConnected();
        accessState.setText(on
                ? "مفعّلة. الوكيل يقدر يشوف الشاشة ويتحكم."
                : "مقفولة. من غيرها الوكيل مش هيقدر يدوس ولا يكتب ولا يقرا الشاشة.");
        accessState.setTextColor(on ? ACCENT : DANGER);
    }

    private void showFrame(final String base64Jpeg) {
        ui.post(new Runnable() {
            @Override
            public void run() {
                try {
                    byte[] bytes = android.util.Base64.decode(base64Jpeg, android.util.Base64.DEFAULT);
                    android.graphics.Bitmap bitmap = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    if (bitmap != null && liveShot != null) {
                        liveShot.setImageBitmap(bitmap);
                        if (liveHint != null) liveHint.setText("شاشة الموبايل · " + bitmap.getWidth() + "×" + bitmap.getHeight());
                    }
                } catch (Exception ignored) {
                    /* a bad frame is skipped */
                }
            }
        });
    }

    private void renderLog() {
        if (logText == null) return;
        StringBuilder out = new StringBuilder();
        synchronized (DeviceLinkService.log) {
            for (String line : DeviceLinkService.log) out.append(line).append('\n');
        }
        logText.setText(out.length() == 0 ? "مفيش نشاط لسه." : out.toString());
        if (logScroll != null) logScroll.post(new Runnable() {
            @Override
            public void run() {
                logScroll.fullScroll(View.FOCUS_DOWN);
            }
        });
    }

    @Override
    public void onLinkState(String status, String deviceId, String message) {
        renderLinkState(status, deviceId, message);
    }

    @Override
    public void onAction(String line) {
        if (logView != null && logView.getVisibility() == View.VISIBLE) renderLog();
    }

    /* ------------------------------------------------------------------ */
    /* Small view helpers                                                  */
    /* ------------------------------------------------------------------ */

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    private GradientDrawable round(int fill, int stroke, int radiusDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fill);
        drawable.setCornerRadius(dp(radiusDp));
        if (stroke != 0) drawable.setStroke(dp(1), stroke);
        return drawable;
    }

    private LinearLayout column() {
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setPadding(dp(16), dp(8), dp(16), dp(20));
        column.setBackgroundColor(BG);
        return column;
    }

    private LinearLayout card() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(round(SURFACE, LINE, 16));
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.bottomMargin = dp(12);
        card.setLayoutParams(params);
        return card;
    }

    private TextView label(String text, float size, int color) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(color);
        view.setLineSpacing(dp(2), 1f);
        return view;
    }

    private Button primaryButton(String text) {
        Button button = new Button(this);
        button.setText(text);
        button.setAllCaps(false);
        button.setTextSize(14);
        button.setTextColor(0xFF08110D);
        button.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        button.setBackground(round(ACCENT, 0, 12));
        button.setPadding(dp(18), dp(8), dp(18), dp(8));
        return button;
    }

    private Button secondaryButton(String text) {
        Button button = new Button(this);
        button.setText(text);
        button.setAllCaps(false);
        button.setTextSize(13.5f);
        button.setTextColor(FG);
        button.setBackground(round(SURFACE_2, LINE, 12));
        button.setPadding(dp(16), dp(8), dp(16), dp(8));
        return button;
    }

    private void toast(String text) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show();
    }

    /* ------------------------------------------------------------------ */
    /* WebView (unchanged behaviour)                                       */
    /* ------------------------------------------------------------------ */

    private void buildWebView() {
        webView = new WebView(this);
        webView.setBackgroundColor(BG);
        webView.setLayoutParams(new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        CookieManager.getInstance().setAcceptCookie(true);
        webView.addJavascriptInterface(new NativeBridge(this), "AIASNative");
        PilotBridge.attach(webView);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl() == null ? null : request.getUrl().toString());
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                if (url != null) {
                    if (url.startsWith(OFFLINE_URL)) showingOffline = true;
                    else if (isLocalAppUrl(url)) showingOffline = false;
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (url != null) showingOffline = url.startsWith(OFFLINE_URL);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null) {
                    String failed = request.getUrl() == null ? "" : request.getUrl().toString();
                    String current = view.getUrl();
                    // The stub this project compiles against has no isMainFrame(),
                    // so compare with the page the WebView is actually on.
                    boolean mainFrame = current == null || failed.equals(current);
                    if (mainFrame && !failed.startsWith(OFFLINE_URL) && !showingOffline) {
                        // The first address can be unreachable for reasons that have
                        // nothing to do with us: a carrier DNS that refuses the name,
                        // a host that is gone. Try the other address once before
                        // giving up, so one build survives a hostname change.
                        if (!triedFallback
                                && AppConfig.FALLBACK_URL != null && AppConfig.FALLBACK_URL.length() > 0
                                && !failed.startsWith(AppConfig.FALLBACK_ORIGIN)) {
                            triedFallback = true;
                            view.stopLoading();
                            view.loadUrl(AppConfig.FALLBACK_URL);
                            return;
                        }
                        showingOffline = true;
                        view.stopLoading();
                        view.loadUrl(offlineUrlFor(failed));
                    }
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFileCallback != null) {
                    pendingFileCallback.onReceiveValue(null);
                    pendingFileCallback = null;
                }
                pendingFileCallback = callback;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                String[] accepts = params == null ? null : params.getAcceptTypes();
                boolean imageOnly = accepts != null && accepts.length > 0;
                boolean hasImageToken = false;
                if (accepts != null) {
                    for (String raw : accepts) {
                        if (raw == null) continue;
                        for (String token : raw.split(",")) {
                            String t = token.trim().toLowerCase(Locale.US);
                            if (t.isEmpty()) continue;
                            if (t.startsWith("image/")) hasImageToken = true;
                            else imageOnly = false;
                        }
                    }
                }
                intent.setType(imageOnly && hasImageToken ? "image/*" : "*/*");
                if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                try {
                    String title = params != null && params.getTitle() != null ? params.getTitle().toString() : "AI Agent Studio";
                    startActivityForResult(Intent.createChooser(intent, title), FILE_CHOOSER_REQUEST);
                    return true;
                } catch (Exception e) {
                    pendingFileCallback = null;
                    callback.onReceiveValue(null);
                    return false;
                }
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                handleDownload(url, userAgent, contentDisposition, mimetype);
            }
        });

        webView.loadUrl(AppConfig.START_URL);
    }

    /**
     * The offline page, told what it is standing in for: the address that failed
     * and the version of the app doing the failing. Without those two the screen
     * is a guess, and a guess is what has cost us two rounds of this already.
     */
    private String offlineUrlFor(String failedUrl) {
        String version = "";
        try {
            android.content.pm.PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            version = String.valueOf(info.versionName) + " (" + info.versionCode + ")";
        } catch (Exception ignored) {
            /* no version to show is better than no offline page */
        }
        return OFFLINE_URL + "?url=" + Uri.encode(failedUrl == null ? "" : failedUrl)
                + "&v=" + Uri.encode(version);
    }

    private boolean isLocalAppUrl(String url) {
        return url.startsWith(AppConfig.APP_ORIGIN)
                || (AppConfig.FALLBACK_ORIGIN != null && AppConfig.FALLBACK_ORIGIN.length() > 0
                    && url.startsWith(AppConfig.FALLBACK_ORIGIN))
                || url.startsWith("http://127.0.0.1:8787")
                || url.startsWith("http://localhost:8787");
    }

    private boolean handleUrl(String url) {
        if (url == null) return false;
        if (isLocalAppUrl(url) || url.startsWith(OFFLINE_URL) || url.startsWith("file:///android_asset/")) return false;
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);
        if (scheme.equals("http") || scheme.equals("https")) {
            openExternal(url);
            return true;
        }
        if (scheme.equals("data") || scheme.equals("blob") || scheme.equals("about") || scheme.equals("javascript")) return false;
        openExternal(url);
        return true;
    }

    private void openExternal(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (Exception ignored) {
            /* no handler for this scheme */
        }
    }

    private void handleDownload(String url, String userAgent, String contentDisposition, String mimetype) {
        if (url == null) return;
        if (url.startsWith("blob:") || url.startsWith("data:")) {
            Toast.makeText(this, "Use the app's export button to save this file.", Toast.LENGTH_LONG).show();
            return;
        }
        if (!isLocalAppUrl(url)) {
            openExternal(url);
            return;
        }
        try {
            String filename = URLUtil.guessFileName(url, contentDisposition, mimetype);
            if (filename == null || filename.trim().isEmpty()) filename = "ai-agent-studio-download";
            filename = filename.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1f]", "_");
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            if (userAgent != null) request.addRequestHeader("User-Agent", userAgent);
            if (mimetype != null && !mimetype.trim().isEmpty()) request.setMimeType(mimetype);
            request.setTitle(filename);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
            DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (manager != null) {
                manager.enqueue(request);
                Toast.makeText(this, "Downloading: " + filename, Toast.LENGTH_SHORT).show();
            }
        } catch (Exception e) {
            Toast.makeText(this, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == SCREEN_CAPTURE_REQUEST) {
            if (resultCode == RESULT_OK && data != null) {
                ScreenShareService.start(this, resultCode, data);
                toast("البث بدأ");
            } else {
                toast("من غير موافقتك على إذن الشاشة مفيش بث");
            }
            ui.postDelayed(new Runnable() {
                @Override
                public void run() {
                    renderShareState();
                }
            }, 600);
            return;
        }
        if (requestCode != FILE_CHOOSER_REQUEST || pendingFileCallback == null) return;
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                List<Uri> uris = new ArrayList<Uri>();
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) uris.add(uri);
                }
                if (!uris.isEmpty()) results = uris.toArray(new Uri[0]);
            } else if (data.getData() != null) {
                results = new Uri[] { data.getData() };
            }
        }
        pendingFileCallback.onReceiveValue(results);
        pendingFileCallback = null;
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.getVisibility() == View.VISIBLE && !showingOffline && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
        renderAccessState();
        if (DeviceLinkService.paired(this)) DeviceLinkService.start(this);
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (voice != null) voice.shutdown();
        ui.removeCallbacks(frameTicker);
        DeviceLinkService.setListener(null);
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }
        if (webView != null) {
            PilotBridge.detach(webView);
            webView.removeJavascriptInterface("AIASNative");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
