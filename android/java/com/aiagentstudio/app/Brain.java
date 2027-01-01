package com.aiagentstudio.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.List;

/**
 * The phone's own model calls.
 *
 * No server sits between this class and the provider. Three wire formats are
 * enough for the providers he uses: OpenAI-compatible chat completions,
 * OpenAI's Responses API (what jarvisai speaks) and Anthropic's messages API.
 * Every call streams, and whatever the provider answers is reported with the
 * provider's own words when it fails, so nothing looks like a silent fallback.
 */
class Brain {

    interface Sink {
        void delta(String text);
        void status(String line);
        void done(String full);
        void error(String message);
    }

    static final class Msg {
        final String role;
        final String content;
        Msg(String role, String content) {
            this.role = role;
            this.content = content;
        }
    }

    static void stream(LocalStore.Provider p, String system, List<Msg> history, Sink sink) {
        try {
            String text;
            if ("anthropic".equals(p.protocol)) text = anthropic(p, system, history, sink);
            else if ("openai-responses".equals(p.protocol)) text = responses(p, system, history, sink);
            else text = openai(p, system, history, sink);
            sink.done(text);
        } catch (Exception e) {
            sink.error(readable(e));
        }
    }

    // ---- wire formats ----------------------------------------------------

    private static String openai(LocalStore.Provider p, String system, List<Msg> history, Sink sink) throws Exception {
        JSONArray messages = new JSONArray();
        messages.put(new JSONObject().put("role", "system").put("content", system));
        for (Msg m : history) messages.put(new JSONObject().put("role", roleFor(m.role)).put("content", m.content));
        JSONObject body = new JSONObject()
                .put("model", p.model)
                .put("stream", true)
                .put("messages", messages);
        HttpURLConnection conn = open(endpoint(p, "/chat/completions"), p);
        write(conn, body.toString());
        StringBuilder full = new StringBuilder();
        BufferedReader reader = reader(conn);
        String line;
        while ((line = reader.readLine()) != null) {
            if (!line.startsWith("data:")) continue;
            String payload = line.substring(5).trim();
            if (payload.isEmpty() || "[DONE]".equals(payload)) continue;
            JSONObject obj = new JSONObject(payload);
            JSONArray choices = obj.optJSONArray("choices");
            if (choices == null || choices.length() == 0) continue;
            JSONObject delta = choices.getJSONObject(0).optJSONObject("delta");
            if (delta == null) continue;
            String chunk = delta.optString("content", "");
            if (chunk.length() > 0) {
                full.append(chunk);
                sink.delta(chunk);
            }
        }
        reader.close();
        return full.toString();
    }

    private static String responses(LocalStore.Provider p, String system, List<Msg> history, Sink sink) throws Exception {
        JSONArray input = new JSONArray();
        for (Msg m : history) {
            input.put(new JSONObject()
                    .put("role", roleFor(m.role))
                    .put("content", new JSONArray().put(new JSONObject()
                            .put("type", "input".equals(m.role) ? "input_text" : "output_text")
                            .put("text", m.content))));
        }
        JSONObject body = new JSONObject()
                .put("model", p.model)
                .put("stream", true)
                .put("instructions", system)
                .put("input", input);
        HttpURLConnection conn = open(endpoint(p, "/responses"), p);
        write(conn, body.toString());
        StringBuilder full = new StringBuilder();
        BufferedReader reader = reader(conn);
        String line;
        while ((line = reader.readLine()) != null) {
            if (!line.startsWith("data:")) continue;
            String payload = line.substring(5).trim();
            if (payload.isEmpty() || "[DONE]".equals(payload)) continue;
            JSONObject obj = new JSONObject(payload);
            if (!"response.output_text.delta".equals(obj.optString("type", ""))) continue;
            String chunk = obj.optString("delta", "");
            if (chunk.length() > 0) {
                full.append(chunk);
                sink.delta(chunk);
            }
        }
        reader.close();
        return full.toString();
    }

    private static String anthropic(LocalStore.Provider p, String system, List<Msg> history, Sink sink) throws Exception {
        JSONArray messages = new JSONArray();
        for (Msg m : history) {
            if ("tool".equals(m.role)) continue;
            messages.put(new JSONObject().put("role", roleFor(m.role)).put("content", m.content));
        }
        JSONObject body = new JSONObject()
                .put("model", p.model)
                .put("max_tokens", 2048)
                .put("stream", true)
                .put("system", system)
                .put("messages", messages);
        HttpURLConnection conn = open(endpoint(p, "/messages"), p);
        conn.setRequestProperty("x-api-key", p.apiKey);
        conn.setRequestProperty("anthropic-version", "2023-06-01");
        write(conn, body.toString());
        StringBuilder full = new StringBuilder();
        BufferedReader reader = reader(conn);
        String line;
        while ((line = reader.readLine()) != null) {
            if (!line.startsWith("data:")) continue;
            String payload = line.substring(5).trim();
            if (payload.isEmpty()) continue;
            JSONObject obj = new JSONObject(payload);
            if (!"content_block_delta".equals(obj.optString("type", ""))) continue;
            JSONObject delta = obj.optJSONObject("delta");
            if (delta == null) continue;
            String chunk = delta.optString("text", "");
            if (chunk.length() > 0) {
                full.append(chunk);
                sink.delta(chunk);
            }
        }
        reader.close();
        return full.toString();
    }

    // ---- plumbing --------------------------------------------------------

    private static String roleFor(String stored) {
        if ("assistant".equals(stored)) return "assistant";
        return "user";
    }

    private static String endpoint(LocalStore.Provider p, String path) {
        String base = p.baseUrl == null ? "" : p.baseUrl.trim();
        while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        return base + path;
    }

    private static HttpURLConnection open(String url, LocalStore.Provider p) throws Exception {
        if (p.baseUrl == null || p.baseUrl.trim().isEmpty()) throw new Exception("No provider address set.");
        if (p.apiKey == null || p.apiKey.trim().isEmpty()) throw new Exception("No key saved for this provider.");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(20000);
        conn.setReadTimeout(120000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("Accept", "text/event-stream");
        if (!"anthropic".equals(p.protocol)) conn.setRequestProperty("Authorization", "Bearer " + p.apiKey.trim());
        return conn;
    }

    private static void write(HttpURLConnection conn, String body) throws Exception {
        byte[] bytes = body.getBytes("UTF-8");
        conn.setFixedLengthStreamingMode(bytes.length);
        OutputStream out = conn.getOutputStream();
        out.write(bytes);
        out.flush();
        out.close();
    }

    private static BufferedReader reader(HttpURLConnection conn) throws Exception {
        int code = conn.getResponseCode();
        if (code >= 400) {
            String detail = "";
            try {
                InputStream err = conn.getErrorStream();
                if (err != null) detail = slurp(err);
            } catch (Exception ignored) {
                // The status code alone still tells him what happened.
            }
            throw new Exception("The provider refused the call (HTTP " + code + ")" + (detail.isEmpty() ? "" : ": " + trim(detail, 300)));
        }
        return new BufferedReader(new InputStreamReader(conn.getInputStream(), "UTF-8"));
    }

    private static String slurp(InputStream in) throws Exception {
        BufferedReader r = new BufferedReader(new InputStreamReader(in, "UTF-8"));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = r.readLine()) != null) sb.append(line);
        r.close();
        return sb.toString();
    }

    private static String trim(String s, int max) {
        return s.length() <= max ? s : s.substring(0, max) + "…";
    }

    private static String readable(Exception e) {
        String m = e.getMessage();
        if (m == null || m.trim().isEmpty()) m = e.getClass().getSimpleName();
        return m;
    }
}
