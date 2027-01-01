package com.aiagentstudio.app;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import java.util.ArrayList;
import java.util.List;

/**
 * Everything the app knows, on the phone, in one SQLite file.
 *
 * There is no account and no server: the providers (with their keys), the
 * personas and every message live here, in the app's private storage. Nothing
 * in this class talks to the network.
 */
class LocalStore extends SQLiteOpenHelper {

    static final String DB_NAME = "nool.db";

    /** One provider: where to send a request and what to call it. */
    static final class Provider {
        long id;
        String name = "";
        String baseUrl = "";
        String apiKey = "";
        String model = "";
        String protocol = "openai";

        String label() {
            String n = name == null || name.isEmpty() ? hostOf(baseUrl) : name;
            String m = model == null || model.isEmpty() ? "no model" : model;
            return n + " · " + m;
        }

        static String hostOf(String url) {
            try {
                String u = url.replace("https://", "").replace("http://", "");
                int slash = u.indexOf('/');
                return slash > 0 ? u.substring(0, slash) : u;
            } catch (Exception e) {
                return "provider";
            }
        }
    }

    static final class Persona {
        long id;
        String name = "";
        String emoji = "🤖";
        String prompt = "";
    }

    static final class Message {
        String role;
        String content;
        Message(String role, String content) {
            this.role = role;
            this.content = content;
        }
    }

    LocalStore(Context context) {
        super(context, DB_NAME, null, 1);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE providers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, base_url TEXT, api_key TEXT, model TEXT, protocol TEXT)");
        db.execSQL("CREATE TABLE personas (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, emoji TEXT, prompt TEXT)");
        db.execSQL("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT, content TEXT, created_at INTEGER)");
        db.execSQL("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
        seedPersonas(db);
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // Nothing to migrate yet: the first release is version 1.
    }

    private void seedPersonas(SQLiteDatabase db) {
        addPersona(db, "نول", "🤖",
                "أنت نول، وكيل ذكي يعمل على تليفون المستخدم نفسه. بتتكلم مصري زي صاحبك، بإيجاز وبلا مقدمات. "
                        + "لو محتاج تشوف الشاشة أو تدوس أو تكتب، استخدم الأوامر المتاحة لك. متقولش إنك مساعد ذكاء اصطناعي.");
        addPersona(db, "مهندس", "🛠️",
                "أنت مهندس برمجيات صريح ومباشر. تشرح السبب قبل الحل، وتكتب كود قصير يعمل. تسأل سؤال واحد بس لو ناقصك حاجة.");
        addPersona(db, "مخطط", "🧭",
                "أنت مخطط. تفكك الطلب لخطوات صغيرة مرتبة، وتقول الخطوة اللي بعدها بوضوح. لا تكتب كود إلا لو طُلب.");
        addPersona(db, "General", "🌍",
                "You are a direct, practical assistant. Answer in the language the user writes in. No preamble, no filler.");
    }

    private void addPersona(SQLiteDatabase db, String name, String emoji, String prompt) {
        ContentValues v = new ContentValues();
        v.put("name", name);
        v.put("emoji", emoji);
        v.put("prompt", prompt);
        db.insert("personas", null, v);
    }

    // ---- providers -------------------------------------------------------

    List<Provider> providers() {
        List<Provider> out = new ArrayList<>();
        Cursor c = getReadableDatabase().rawQuery("SELECT id, name, base_url, api_key, model, protocol FROM providers ORDER BY id ASC", null);
        try {
            while (c.moveToNext()) {
                Provider p = new Provider();
                p.id = c.getLong(0);
                p.name = nz(c.getString(1));
                p.baseUrl = nz(c.getString(2));
                p.apiKey = nz(c.getString(3));
                p.model = nz(c.getString(4));
                p.protocol = nz(c.getString(5));
                if (p.protocol.isEmpty()) p.protocol = "openai";
                out.add(p);
            }
        } finally {
            c.close();
        }
        return out;
    }

    long saveProvider(Provider p) {
        ContentValues v = new ContentValues();
        v.put("name", p.name);
        v.put("base_url", p.baseUrl);
        v.put("api_key", p.apiKey);
        v.put("model", p.model);
        v.put("protocol", p.protocol);
        if (p.id > 0) {
            getWritableDatabase().update("providers", v, "id = ?", new String[] { String.valueOf(p.id) });
            return p.id;
        }
        long id = getWritableDatabase().insert("providers", null, v);
        p.id = id;
        return id;
    }

    void deleteProvider(long id) {
        getWritableDatabase().delete("providers", "id = ?", new String[] { String.valueOf(id) });
        if (activeProviderId() == id) setSetting("active_provider", "");
    }

    long activeProviderId() {
        try {
            return Long.parseLong(getSetting("active_provider", "0"));
        } catch (Exception e) {
            return 0;
        }
    }

    void setActiveProvider(long id) {
        setSetting("active_provider", String.valueOf(id));
    }

    Provider activeProvider() {
        long id = activeProviderId();
        List<Provider> all = providers();
        if (all.isEmpty()) return null;
        for (Provider p : all) {
            if (p.id == id) return p;
        }
        return all.get(0);
    }

    // ---- personas --------------------------------------------------------

    List<Persona> personas() {
        List<Persona> out = new ArrayList<>();
        Cursor c = getReadableDatabase().rawQuery("SELECT id, name, emoji, prompt FROM personas ORDER BY id ASC", null);
        try {
            while (c.moveToNext()) {
                Persona p = new Persona();
                p.id = c.getLong(0);
                p.name = nz(c.getString(1));
                p.emoji = nz(c.getString(2));
                p.prompt = nz(c.getString(3));
                out.add(p);
            }
        } finally {
            c.close();
        }
        return out;
    }

    Persona activePersona() {
        List<Persona> all = personas();
        if (all.isEmpty()) return null;
        long id;
        try {
            id = Long.parseLong(getSetting("active_persona", "0"));
        } catch (Exception e) {
            id = 0;
        }
        for (Persona p : all) {
            if (p.id == id) return p;
        }
        return all.get(0);
    }

    void setActivePersona(long id) {
        setSetting("active_persona", String.valueOf(id));
    }

    // ---- messages --------------------------------------------------------

    void addMessage(String role, String content) {
        ContentValues v = new ContentValues();
        v.put("role", role);
        v.put("content", content == null ? "" : content);
        v.put("created_at", System.currentTimeMillis());
        getWritableDatabase().insert("messages", null, v);
    }

    List<Message> messages() {
        List<Message> out = new ArrayList<>();
        Cursor c = getReadableDatabase().rawQuery("SELECT role, content FROM messages ORDER BY id ASC", null);
        try {
            while (c.moveToNext()) out.add(new Message(nz(c.getString(0)), nz(c.getString(1))));
        } finally {
            c.close();
        }
        return out;
    }

    void clearMessages() {
        getWritableDatabase().delete("messages", null, null);
    }

    // ---- settings --------------------------------------------------------

    String getSetting(String key, String fallback) {
        Cursor c = getReadableDatabase().rawQuery("SELECT value FROM settings WHERE key = ?", new String[] { key });
        try {
            if (c.moveToFirst()) {
                String v = c.getString(0);
                return v == null ? fallback : v;
            }
        } finally {
            c.close();
        }
        return fallback;
    }

    void setSetting(String key, String value) {
        ContentValues v = new ContentValues();
        v.put("key", key);
        v.put("value", value == null ? "" : value);
        getWritableDatabase().insertWithOnConflict("settings", null, v, SQLiteDatabase.CONFLICT_REPLACE);
    }

    private static String nz(String s) {
        return s == null ? "" : s;
    }
}
