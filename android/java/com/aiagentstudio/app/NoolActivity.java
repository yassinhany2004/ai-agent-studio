package com.aiagentstudio.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.ArrayAdapter;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Nool on the phone: the chat, the personas, and the device tools.
 *
 * The model runs nowhere but here. A reply that asks for a device action is
 * executed against the accessibility service and its result is fed straight
 * back, so the agent can read the screen, tap what it read, type, and open an
 * app without any server in between.
 */
public class NoolActivity extends Activity {

    private static final int BG = 0xFF080B12;
    private static final int SURFACE = 0xFF121821;
    private static final int SURFACE_2 = 0xFF18202B;
    private static final int LINE = 0xFF24303D;
    private static final int FG = 0xFFE9EEF5;
    private static final int MUTED = 0xFF8B9AAC;
    private static final int ACCENT = 0xFF58C1A0;
    private static final int DANGER = 0xFFE0625D;

    private static final int MAX_TOOL_ROUNDS = 6;

    /** The only way the model can touch the phone: a token it writes in its reply. */
    private static final Pattern COMMAND = Pattern.compile(
            "\\[\\[(read_screen|tap_text|type_text|open_app|back|home)(?::([^\\]]*))?\\]\\]");

    private static final String TOOL_PROMPT =
            "\n\nYou are running inside the user's own Android phone and you can act on it. "
                    + "To act, write exactly one command token in your reply, on its own line:\n"
                    + "[[read_screen]]  read what is on the screen now (each line is: label [x,y])\n"
                    + "[[tap_text:some label]]  tap the element whose label contains that text\n"
                    + "[[type_text:some text]]  type into the focused field\n"
                    + "[[open_app:app name]]  open an installed app\n"
                    + "[[back]]  press back\n"
                    + "[[home]]  go to the home screen\n"
                    + "Write one token per reply and nothing after it. The result comes back to you as the next message. "
                    + "When you are done, answer normally with no token.";

    private LocalStore store;
    private LinearLayout feed;
    private ScrollView scroller;
    private EditText input;
    private TextView statusLine;
    private Button sendButton;

    private TextView streamingView;
    private final StringBuilder streaming = new StringBuilder();
    private boolean busy = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        store = new LocalStore(this);
        buildUi();
        renderHistory();
        refreshStatus();
    }

    // ---- layout ----------------------------------------------------------

    private void buildUi() {
        Window window = getWindow();
        window.setStatusBarColor(BG);
        window.setNavigationBarColor(BG);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.VERTICAL);
        header.setPadding(dp(14), dp(12), dp(14), dp(8));

        TextView title = new TextView(this);
        title.setText("Nool");
        title.setTextColor(FG);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        header.addView(title);

        statusLine = new TextView(this);
        statusLine.setTextColor(MUTED);
        statusLine.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        statusLine.setPadding(0, dp(2), 0, dp(8));
        header.addView(statusLine);

        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.addView(chip("المزود", new View.OnClickListener() {
            public void onClick(View v) {
                showProviders();
            }
        }));
        actions.addView(chip("الشخصية", new View.OnClickListener() {
            public void onClick(View v) {
                showPersonas();
            }
        }));
        actions.addView(chip("الجهاز", new View.OnClickListener() {
            public void onClick(View v) {
                openAccessibilitySettings();
            }
        }));
        actions.addView(chip("مسح", new View.OnClickListener() {
            public void onClick(View v) {
                confirmClear();
            }
        }));
        header.addView(actions);
        root.addView(header);

        View hairline = new View(this);
        hairline.setBackgroundColor(LINE);
        root.addView(hairline, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));

        scroller = new ScrollView(this);
        scroller.setFillViewport(true);
        feed = new LinearLayout(this);
        feed.setOrientation(LinearLayout.VERTICAL);
        feed.setPadding(dp(12), dp(12), dp(12), dp(12));
        scroller.addView(feed, new ScrollView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(scroller, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        LinearLayout composer = new LinearLayout(this);
        composer.setOrientation(LinearLayout.HORIZONTAL);
        composer.setPadding(dp(10), dp(8), dp(10), dp(10));
        composer.setBackgroundColor(SURFACE);

        input = new EditText(this);
        input.setHint("اكتب هنا");
        input.setHintTextColor(MUTED);
        input.setTextColor(FG);
        input.setBackgroundColor(SURFACE_2);
        input.setPadding(dp(12), dp(10), dp(12), dp(10));
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setMaxLines(5);
        input.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        composer.addView(input, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        sendButton = new Button(this);
        sendButton.setText("إرسال");
        sendButton.setAllCaps(false);
        sendButton.setTextColor(0xFF07120F);
        sendButton.setBackgroundColor(ACCENT);
        sendButton.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                String text = input.getText().toString().trim();
                if (text.isEmpty() || busy) return;
                input.setText("");
                startTurn(text);
            }
        });
        LinearLayout.LayoutParams sendParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sendParams.leftMargin = dp(8);
        composer.addView(sendButton, sendParams);

        root.addView(composer);
        setContentView(root);
    }

    private TextView chip(String label, View.OnClickListener click) {
        TextView view = new TextView(this);
        view.setText(label);
        view.setTextColor(FG);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        view.setPadding(dp(12), dp(7), dp(12), dp(7));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(SURFACE_2);
        bg.setCornerRadius(dp(16));
        bg.setStroke(dp(1), LINE);
        view.setBackground(bg);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.rightMargin = dp(6);
        view.setLayoutParams(params);
        view.setOnClickListener(click);
        return view;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    // ---- rendering -------------------------------------------------------

    private void renderHistory() {
        feed.removeAllViews();
        for (LocalStore.Message m : store.messages()) {
            if ("tool".equals(m.role)) addBubble("أداة الجهاز\n" + m.content, false, MUTED, true);
            else addBubble(m.content, "user".equals(m.role), "user".equals(m.role) ? FG : FG, false);
        }
        scrollToEnd();
    }

    private TextView addBubble(String text, boolean mine, int color, boolean dim) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);

        TextView bubble = new TextView(this);
        bubble.setText(text);
        bubble.setTextColor(dim ? MUTED : color);
        bubble.setTextSize(TypedValue.COMPLEX_UNIT_SP, dim ? 12 : 15);
        bubble.setPadding(dp(12), dp(9), dp(12), dp(9));
        bubble.setTextIsSelectable(true);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(mine ? 0xFF17303A : SURFACE);
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(1), mine ? 0xFF1F4A56 : LINE);
        bubble.setBackground(bg);

        row.addView(bubble, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowParams.topMargin = dp(6);
        row.setGravity(mine ? Gravity.START : Gravity.END);
        feed.addView(row, rowParams);
        return bubble;
    }

    private void addNote(String text, int color) {
        TextView note = new TextView(this);
        note.setText(text);
        note.setTextColor(color);
        note.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        note.setPadding(dp(4), dp(3), dp(4), dp(3));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(2);
        feed.addView(note, params);
    }

    private void scrollToEnd() {
        scroller.post(new Runnable() {
            public void run() {
                scroller.fullScroll(View.FOCUS_DOWN);
            }
        });
    }

    private void refreshStatus() {
        LocalStore.Provider p = store.activeProvider();
        LocalStore.Persona persona = store.activePersona();
        String who = p == null ? "لا يوجد مزود بعد · اضغط المزود" : p.label();
        String person = persona == null ? "" : persona.emoji + " " + persona.name;
        String device = PilotAccessibilityService.isConnected() ? "الجهاز متاح" : "الجهاز غير مفعّل";
        statusLine.setText(who + (person.isEmpty() ? "" : "  ·  " + person) + "  ·  " + device);
        statusLine.setTextColor(p == null || !PilotAccessibilityService.isConnected() ? DANGER : MUTED);
    }

    // ---- the turn --------------------------------------------------------

    private void startTurn(final String userText) {
        LocalStore.Provider provider = store.activeProvider();
        if (provider == null) {
            addBubble(userText, true, FG, false);
            addNote("مفيش مزود محفوظ. اضغط \"المزود\" وحط الاسم والرابط والمفتاح والموديل.", DANGER);
            scrollToEnd();
            return;
        }
        store.addMessage("user", userText);
        addBubble(userText, true, FG, false);
        scrollToEnd();
        runRound(0);
    }

    private void runRound(final int round) {
        final LocalStore.Provider provider = store.activeProvider();
        if (provider == null) {
            refreshStatus();
            return;
        }
        if (round > MAX_TOOL_ROUNDS) {
            addNote("وقفت بعد " + MAX_TOOL_ROUNDS + " خطوات على الجهاز.", MUTED);
            setBusy(false);
            return;
        }
        setBusy(true);

        LocalStore.Persona persona = store.activePersona();
        String system = (persona == null ? "" : persona.prompt) + TOOL_PROMPT;

        final List<Brain.Msg> history = new ArrayList<>();
        for (LocalStore.Message m : store.messages()) {
            if ("tool".equals(m.role)) history.add(new Brain.Msg("user", "TOOL RESULT:\n" + m.content));
            else history.add(new Brain.Msg(m.role, m.content));
        }

        streaming.setLength(0);
        streamingView = addBubble("", false, FG, false);
        addNote(provider.label(), MUTED);
        scrollToEnd();

        final String modelLabel = provider.label();
        new Thread(new Runnable() {
            public void run() {
                Brain.stream(provider, system, history, new Brain.Sink() {
                    public void delta(final String text) {
                        runOnUiThread(new Runnable() {
                            public void run() {
                                streaming.append(text);
                                if (streamingView != null) streamingView.setText(streaming.toString());
                                scrollToEnd();
                            }
                        });
                    }

                    public void status(String line) {
                        // Reserved for provider notices; nothing to show yet.
                    }

                    public void done(final String full) {
                        runOnUiThread(new Runnable() {
                            public void run() {
                                finishReply(provider, full, round);
                            }
                        });
                    }

                    public void error(final String message) {
                        runOnUiThread(new Runnable() {
                            public void run() {
                                if (streamingView != null && streaming.length() == 0) {
                                    feed.removeView((View) streamingView.getParent());
                                }
                                addNote("تعذّر الرد من " + modelLabel + ": " + message, DANGER);
                                store.addMessage("assistant", "(failed: " + message + ")");
                                setBusy(false);
                                scrollToEnd();
                            }
                        });
                    }
                });
            }
        }).start();
    }

    /** The reply is in: show it, then act on a device command if it asked for one. */
    private void finishReply(LocalStore.Provider provider, String full, int round) {
        if (full == null) full = "";
        if (streamingView != null) streamingView.setText(full);
        store.addMessage("assistant", full);
        scrollToEnd();

        Matcher matcher = COMMAND.matcher(full);
        if (!matcher.find()) {
            setBusy(false);
            return;
        }
        final String action = matcher.group(1);
        final String arg = matcher.group(2) == null ? "" : matcher.group(2).trim();
        addNote("▸ " + action + (arg.isEmpty() ? "" : ": " + arg), ACCENT);
        final String result = executeAction(action, arg);
        store.addMessage("tool", action + (arg.isEmpty() ? "" : " " + arg) + "\n" + result);
        addBubble("أداة الجهاز\n" + result, false, MUTED, true);
        scrollToEnd();
        runRound(round + 1);
    }

    // ---- device tools ----------------------------------------------------

    private String executeAction(String action, String arg) {
        try {
            if ("read_screen".equals(action)) return readScreen();
            if ("tap_text".equals(action)) return tapText(arg);
            if ("type_text".equals(action)) return typeText(arg);
            if ("open_app".equals(action)) return openApp(arg);
            if ("back".equals(action)) return act("{\"type\":\"back\"}");
            if ("home".equals(action)) return act("{\"type\":\"home\"}");
            return "Unknown action.";
        } catch (Exception e) {
            return "Failed: " + e.getClass().getSimpleName();
        }
    }

    private String readScreen() throws Exception {
        JSONObject json = PilotAccessibilityService.runAction(new JSONObject().put("type", "read"));
        if (json == null) return "The accessibility service is off.";
        if (!json.optBoolean("ok", false)) return "The screen could not be read: " + json.optString("error", "unknown");
        String text = json.optString("text", "");
        if (text.length() > 4000) text = text.substring(0, 4000) + "\n… (cut)";
        return "Package: " + json.optString("package", "?") + "\n" + (text.isEmpty() ? "(nothing readable on this screen)" : text);
    }

    private String tapText(String label) throws Exception {
        if (label.isEmpty()) return "No label given.";
        JSONObject json = PilotAccessibilityService.runAction(new JSONObject().put("type", "read"));
        if (json == null) return "The accessibility service is off.";
        String text = json.optString("text", "");
        String wanted = label.toLowerCase();
        String[] lines = text.split("\n");
        for (String line : lines) {
            int open = line.lastIndexOf('[');
            int close = line.lastIndexOf(']');
            if (open <= 0 || close <= open) continue;
            String visible = line.substring(0, open).toLowerCase().trim();
            if (!visible.contains(wanted)) continue;
            String[] parts = line.substring(open + 1, close).split(",");
            if (parts.length != 2) continue;
            JSONObject tap = new JSONObject();
            tap.put("type", "tap");
            tap.put("x", Double.parseDouble(parts[0].trim()));
            tap.put("y", Double.parseDouble(parts[1].trim()));
            JSONObject parsed = PilotAccessibilityService.runAction(tap);
            return parsed != null && parsed.optBoolean("ok", false) ? "Tapped \"" + line.substring(0, open).trim() + "\"." : "Tap failed: " + parsed.optString("error", "?");
        }
        return "Nothing on this screen matches \"" + label + "\".";
    }

    private String typeText(String text) throws Exception {
        if (text.isEmpty()) return "No text given.";
        JSONObject action = new JSONObject();
        action.put("type", "type");
        action.put("text", text);
        JSONObject parsed = PilotAccessibilityService.runAction(action);
        return parsed != null && parsed.optBoolean("ok", false) ? "Typed it into the focused field." : "Typing failed: " + (parsed == null ? "service off" : parsed.optString("error", "?"));
    }

    private String openApp(String name) throws Exception {
        if (name.isEmpty()) return "No app name given.";
        JSONObject result = NativeActions.openApp(this, name);
        if (!result.optBoolean("ok", false)) return "Could not open it: " + result.optString("error", "no match");
        return "Opened " + result.optString("label", name) + ".";
    }

    private String act(String json) throws Exception {
        JSONObject parsed = PilotAccessibilityService.runAction(new JSONObject(json));
        return parsed != null && parsed.optBoolean("ok", false) ? "Done." : "Failed: " + (parsed == null ? "service off" : parsed.optString("error", "?"));
    }

    // ---- dialogs ---------------------------------------------------------

    private void showProviders() {
        final List<LocalStore.Provider> saved = store.providers();
        final List<String> labels = new ArrayList<>();
        for (LocalStore.Provider p : saved) labels.add(p.label() + (p.id == store.activeProviderId() ? "  ✓" : ""));
        labels.add("+ إضافة مزود");

        new AlertDialog.Builder(this)
                .setTitle("المزود")
                .setItems(labels.toArray(new String[0]), new android.content.DialogInterface.OnClickListener() {
                    public void onClick(android.content.DialogInterface d, int which) {
                        if (which == saved.size()) {
                            editProvider(null);
                            return;
                        }
                        LocalStore.Provider p = saved.get(which);
                        store.setActiveProvider(p.id);
                        refreshStatus();
                        Toast.makeText(NoolActivity.this, "بقى " + p.label(), Toast.LENGTH_SHORT).show();
                    }
                })
                .setNegativeButton("إغلاق", null)
                .show();
    }

    private void editProvider(final LocalStore.Provider existing) {
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(16), dp(8), dp(16), dp(8));

        final EditText name = field(form, "الاسم (مثال: jarvisai)", existing == null ? "" : existing.name, false);
        final EditText base = field(form, "الرابط (https://.../v1)", existing == null ? "" : existing.baseUrl, false);
        final EditText key = field(form, "المفتاح", existing == null ? "" : existing.apiKey, true);
        final EditText model = field(form, "الموديل (gpt-6.1-sol)", existing == null ? "" : existing.model, false);

        TextView protocolLabel = new TextView(this);
        protocolLabel.setText("نوع الـ API");
        protocolLabel.setTextColor(MUTED);
        protocolLabel.setPadding(0, dp(8), 0, dp(2));
        form.addView(protocolLabel);

        final Spinner protocol = new Spinner(this);
        String[] options = new String[] { "openai (chat/completions)", "openai-responses (/responses)", "anthropic (/messages)" };
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, options);
        protocol.setAdapter(adapter);
        if (existing != null) {
            if ("openai-responses".equals(existing.protocol)) protocol.setSelection(1);
            else if ("anthropic".equals(existing.protocol)) protocol.setSelection(2);
        }
        form.addView(protocol);

        new AlertDialog.Builder(this)
                .setTitle(existing == null ? "مزود جديد" : "تعديل المزود")
                .setView(form)
                .setPositiveButton("حفظ", new android.content.DialogInterface.OnClickListener() {
                    public void onClick(android.content.DialogInterface d, int which) {
                        LocalStore.Provider p = new LocalStore.Provider();
                        p.id = existing == null ? 0 : existing.id;
                        p.name = name.getText().toString().trim();
                        p.baseUrl = base.getText().toString().trim();
                        p.apiKey = key.getText().toString().trim();
                        p.model = model.getText().toString().trim();
                        int at = protocol.getSelectedItemPosition();
                        p.protocol = at == 1 ? "openai-responses" : at == 2 ? "anthropic" : "openai";
                        if (p.baseUrl.isEmpty() || p.apiKey.isEmpty() || p.model.isEmpty()) {
                            Toast.makeText(NoolActivity.this, "الرابط والمفتاح والموديل مطلوبين", Toast.LENGTH_LONG).show();
                            return;
                        }
                        long id = store.saveProvider(p);
                        store.setActiveProvider(id);
                        refreshStatus();
                    }
                })
                .setNeutralButton(existing == null ? "إلغاء" : "حذف", new android.content.DialogInterface.OnClickListener() {
                    public void onClick(android.content.DialogInterface d, int which) {
                        if (existing != null) {
                            store.deleteProvider(existing.id);
                            refreshStatus();
                        }
                    }
                })
                .show();
    }

    private EditText field(LinearLayout parent, String hint, String value, boolean secret) {
        EditText edit = new EditText(this);
        edit.setHint(hint);
        edit.setText(value);
        edit.setHintTextColor(MUTED);
        edit.setTextColor(FG);
        edit.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        edit.setInputType(secret
                ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD
                : InputType.TYPE_CLASS_TEXT);
        edit.setPadding(0, dp(6), 0, dp(6));
        parent.addView(edit);
        return edit;
    }

    private void showPersonas() {
        final List<LocalStore.Persona> list = store.personas();
        String[] labels = new String[list.size()];
        for (int i = 0; i < list.size(); i++) {
            LocalStore.Persona p = list.get(i);
            labels[i] = p.emoji + "  " + p.name;
        }
        new AlertDialog.Builder(this)
                .setTitle("الشخصية")
                .setItems(labels, new android.content.DialogInterface.OnClickListener() {
                    public void onClick(android.content.DialogInterface d, int which) {
                        store.setActivePersona(list.get(which).id);
                        refreshStatus();
                    }
                })
                .setNegativeButton("إغلاق", null)
                .show();
    }

    private void confirmClear() {
        new AlertDialog.Builder(this)
                .setTitle("مسح المحادثة")
                .setMessage("هتتمسح كل الرسائل من على التليفون. مفيش نسخة تانية.")
                .setPositiveButton("امسح", new android.content.DialogInterface.OnClickListener() {
                    public void onClick(android.content.DialogInterface d, int which) {
                        store.clearMessages();
                        renderHistory();
                    }
                })
                .setNegativeButton("إلغاء", null)
                .show();
    }

    private void openAccessibilitySettings() {
        try {
            startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            Toast.makeText(this, "فعّل Nool من قائمة إمكانية الوصول", Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(this, "افتح الإعدادات > إمكانية الوصول", Toast.LENGTH_LONG).show();
        }
    }

    private void setBusy(boolean value) {
        busy = value;
        if (sendButton != null) {
            sendButton.setEnabled(!value);
            sendButton.setAlpha(value ? 0.5f : 1f);
        }
        refreshStatus();
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshStatus();
    }
}
