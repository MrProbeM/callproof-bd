package com.callproof.bd;

import android.Manifest;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.os.Build;
import android.provider.CallLog;
import android.provider.Settings;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Shared sync core for the pilot: manual Sync now, the 15-minute periodic
 * JobScheduler job, the after-call PHONE_STATE trigger and boot re-arm all
 * funnel through here.
 *
 * Rules that never change:
 * - Only the user-selected office SIM account is queried (filter in the
 *   ContentResolver selection, before anything is read into memory).
 * - Only calls newer than the last-synced timestamp are sent. The first
 *   sync looks back at most 7 days so a pilot phone does not upload its
 *   whole history.
 * - Failed posts go to an offline queue file (one JSON payload per line)
 *   and are retried first on the next sync; the server dedupes, so a
 *   retry after an ambiguous failure cannot double-count.
 */
final class SyncEngine {

    static final String PREFS = "callproof";
    static final int JOB_PERIODIC = 1001;
    static final int JOB_AFTER_CALL = 1002;
    private static final long FIRST_SYNC_LOOKBACK_MS = 7L * 24 * 60 * 60 * 1000;
    private static final int MAX_BATCH = 500;
    private static final Object LOCK = new Object();

    private SyncEngine() { }

    static class Call {
        String number, name, type, account;
        long timestamp;
        int durationSec;
    }

    static class Result {
        boolean ok;
        int sent;
        int queued;
        String message;
        Result(boolean ok, int sent, int queued, String message) {
            this.ok = ok; this.sent = sent; this.queued = queued; this.message = message;
        }
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean hasPerms(Context ctx) {
        return ctx.checkSelfPermission(Manifest.permission.READ_CALL_LOG)
                == PackageManager.PERMISSION_GRANTED
            && ctx.checkSelfPermission(Manifest.permission.READ_PHONE_STATE)
                == PackageManager.PERMISSION_GRANTED;
    }

    /** Server base URL, e.g. https://sync.example.com — no trailing slash. */
    static String serverUrl(Context ctx) {
        SharedPreferences p = prefs(ctx);
        String url = p.getString("serverUrl", "");
        if (url == null || url.trim().isEmpty()) {
            // v0 stored a full endpoint (…/api/calls); migrate by stripping it.
            url = p.getString("endpoint", "");
            if (url != null && url.endsWith("/api/calls"))
                url = url.substring(0, url.length() - "/api/calls".length());
        }
        return normalizeBase(url);
    }

    static String normalizeBase(String url) {
        if (url == null) return "";
        String u = url.trim();
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        if (u.endsWith("/api/calls")) u = u.substring(0, u.length() - "/api/calls".length());
        return u;
    }

    static String staffToken(Context ctx) { return prefs(ctx).getString("staffToken", ""); }

    static boolean isJoined(Context ctx) {
        String t = staffToken(ctx);
        return t != null && !t.isEmpty() && !serverUrl(ctx).isEmpty();
    }

    // ---------- scheduling ----------
    /** 15-minute periodic job (Android's minimum period). Persisted across reboot. */
    static void schedulePeriodic(Context ctx) {
        try { schedulePeriodicInner(ctx); } catch (Throwable ignored) { }
    }
    private static void schedulePeriodicInner(Context ctx) {
        JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js == null) return;
        JobInfo job = new JobInfo.Builder(JOB_PERIODIC,
                new ComponentName(ctx, SyncJobService.class))
                .setPeriodic(15 * 60 * 1000L)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .build();
        js.schedule(job);
    }

    /** One-off sync shortly after a call ends (call log needs a moment to settle). */
    static void scheduleAfterCall(Context ctx) {
        try { scheduleAfterCallInner(ctx); } catch (Throwable ignored) { }
    }
    private static void scheduleAfterCallInner(Context ctx) {
        JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js == null) return;
        JobInfo job = new JobInfo.Builder(JOB_AFTER_CALL,
                new ComponentName(ctx, SyncJobService.class))
                .setMinimumLatency(20 * 1000L)
                .setOverrideDeadline(2 * 60 * 1000L)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .build();
        js.schedule(job);
    }

    // ---------- call-log query (office SIM only, at query time) ----------
    static List<Call> loadCalls(Context ctx, String account, long newerThan, int limit) {
        List<Call> out = new ArrayList<>();
        if (!hasPerms(ctx) || account == null) return out;
        String[] cols = {CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME,
                CallLog.Calls.TYPE, CallLog.Calls.DATE, CallLog.Calls.DURATION,
                CallLog.Calls.PHONE_ACCOUNT_ID};
        String selection = CallLog.Calls.PHONE_ACCOUNT_ID + " = ? AND "
                + CallLog.Calls.DATE + " > ?";
        String[] args = {account, String.valueOf(newerThan)};
        try (Cursor c = ctx.getContentResolver().query(CallLog.Calls.CONTENT_URI, cols,
                selection, args, CallLog.Calls.DATE + " DESC")) {
            if (c == null) return out;
            while (c.moveToNext() && out.size() < limit) {
                Call call = new Call();
                call.number = nz(c.getString(0));
                call.name = nz(c.getString(1));
                call.type = typeName(c.getInt(2));
                call.timestamp = c.getLong(3);
                call.durationSec = c.getInt(4);
                call.account = nz(c.getString(5));
                out.add(call);
            }
        } catch (Throwable ignored) { }
        return out;
    }

    static String nz(String s) { return s == null ? "" : s; }

    static String typeName(int t) {
        switch (t) {
            case CallLog.Calls.INCOMING_TYPE: return "incoming";
            case CallLog.Calls.OUTGOING_TYPE: return "outgoing";
            case CallLog.Calls.MISSED_TYPE: return "missed";
            case CallLog.Calls.REJECTED_TYPE: return "rejected";
            case CallLog.Calls.BLOCKED_TYPE: return "blocked";
            default: return "other";
        }
    }

    // ---------- payload ----------
    static String deviceId(Context ctx) {
        String id = Settings.Secure.getString(
                ctx.getContentResolver(), Settings.Secure.ANDROID_ID);
        return Build.MANUFACTURER + " " + Build.MODEL
                + " (" + (id == null ? "unknown" : tail(id)) + ")";
    }
    static String tail(String s) { if (s == null) return ""; return s.length() > 6 ? s.substring(s.length() - 6) : s; }

    static String esc(String s) {
        return nz(s).replace("\\", "\\\\").replace("\"", "\\\"")
                .replace("\n", "\\n").replace("\r", "\\r");
    }

    static String payloadJson(Context ctx, String officeAccount, List<Call> calls) {
        StringBuilder sb = new StringBuilder();
        sb.append("{\"device\":\"").append(esc(deviceId(ctx))).append("\",");
        sb.append("\"officeAccount\":\"").append(esc(officeAccount)).append("\",");
        sb.append("\"exportedAt\":").append(System.currentTimeMillis()).append(",\"calls\":[");
        for (int i = 0; i < calls.size(); i++) {
            Call c = calls.get(i);
            if (i > 0) sb.append(',');
            sb.append("{\"number\":\"").append(esc(c.number)).append("\",");
            sb.append("\"name\":\"").append(esc(c.name)).append("\",");
            sb.append("\"type\":\"").append(c.type).append("\",");
            sb.append("\"timestamp\":").append(c.timestamp).append(",");
            sb.append("\"durationSec\":").append(c.durationSec).append(",");
            sb.append("\"account\":\"").append(esc(c.account)).append("\"}");
        }
        sb.append("]}");
        return sb.toString();
    }

    // ---------- offline queue (JSON lines) ----------
    static File queueFile(Context ctx) { return new File(ctx.getFilesDir(), "pending-queue.jsonl"); }

    static int queueCount(Context ctx) {
        File f = queueFile(ctx);
        if (!f.exists()) return 0;
        int n = 0;
        try (BufferedReader r = new BufferedReader(new InputStreamReader(
                new FileInputStream(f), StandardCharsets.UTF_8))) {
            while (r.readLine() != null) n++;
        } catch (Exception ignored) { }
        // v0 single-payload file also counts as one pending batch.
        if (new File(ctx.getFilesDir(), "pending.json").exists()) n++;
        return n;
    }

    private static void enqueue(Context ctx, String payload) {
        try (FileOutputStream fos = new FileOutputStream(queueFile(ctx), true)) {
            fos.write((payload + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) { }
    }

    // ---------- field-update offline queue (JSON lines, separate file) ----------
    static File fieldQueueFile(Context ctx) {
        return new File(ctx.getFilesDir(), "field-updates-queue.jsonl");
    }

    static int fieldQueueCount(Context ctx) {
        File f = fieldQueueFile(ctx);
        if (!f.exists()) return 0;
        int n = 0;
        try (BufferedReader r = new BufferedReader(new InputStreamReader(
                new FileInputStream(f), StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) if (!line.trim().isEmpty()) n++;
        } catch (Exception ignored) { }
        return n;
    }

    static boolean enqueueFieldUpdate(Context ctx, String payload) {
        try (FileOutputStream fos = new FileOutputStream(fieldQueueFile(ctx), true)) {
            fos.write((payload + "\n").getBytes(StandardCharsets.UTF_8));
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** Queued field updates as a JSON array string, for Export JSON. */
    static String fieldUpdatesJsonArray(Context ctx) {
        StringBuilder sb = new StringBuilder("[");
        File f = fieldQueueFile(ctx);
        if (f.exists()) {
            try (BufferedReader r = new BufferedReader(new InputStreamReader(
                    new FileInputStream(f), StandardCharsets.UTF_8))) {
                String line; boolean first = true;
                while ((line = r.readLine()) != null) {
                    if (line.trim().isEmpty()) continue;
                    if (!first) sb.append(',');
                    first = false;
                    sb.append(line.trim());
                }
            } catch (Exception ignored) { }
        }
        return sb.append(']').toString();
    }

    /**
     * Retry queued field updates against {base}/api/field-updates with the
     * same Bearer staff-token auth as /api/calls. Failure keeps the queue
     * intact and never throws. Returns remaining queued count.
     */
    static int flushFieldQueue(Context ctx) {
        try {
            String base = serverUrl(ctx);
            String token = staffToken(ctx);
            if (base.isEmpty() || token == null || token.isEmpty())
                return fieldQueueCount(ctx);
            File f = fieldQueueFile(ctx);
            if (!f.exists()) return 0;
            List<String> lines = new ArrayList<>();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(
                    new FileInputStream(f), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null)
                    if (!line.trim().isEmpty()) lines.add(line);
            } catch (Exception e) {
                return fieldQueueCount(ctx);
            }
            String url = base + "/api/field-updates";
            List<String> remaining = new ArrayList<>();
            boolean stopped = false;
            for (String line : lines) {
                if (stopped || !postJson(url, token, line)) {
                    stopped = true;
                    remaining.add(line);
                }
            }
            if (remaining.isEmpty()) {
                f.delete();
                return 0;
            }
            try (FileOutputStream fos = new FileOutputStream(f, false)) {
                for (String line : remaining)
                    fos.write((line + "\n").getBytes(StandardCharsets.UTF_8));
            } catch (Exception ignored) { }
            return remaining.size();
        } catch (Throwable t) {
            return fieldQueueCount(ctx);
        }
    }

    /** Export payload: calls payload plus any locally queued field updates. */
    static String exportJson(Context ctx, String officeAccount, List<Call> calls) {
        String base = payloadJson(ctx, officeAccount, calls);
        String field = fieldUpdatesJsonArray(ctx);
        if (base.endsWith("}"))
            return base.substring(0, base.length() - 1)
                    + ",\"fieldUpdates\":" + field + "}";
        return base;
    }

    /** BD-friendly phone key: digits only, last 10 (01… / +8801… match). */
    static String normalizePhone(String number) {
        if (number == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < number.length(); i++) {
            char c = number.charAt(i);
            if (c >= '0' && c <= '9') sb.append(c);
        }
        String d = sb.toString();
        return d.length() > 10 ? d.substring(d.length() - 10) : d;
    }

    /** Try to flush queued payloads. Returns true if the queue is empty afterwards. */
    private static boolean flushQueue(Context ctx, String url, String token) {
        // v0 pending.json first (single payload, no trailing newline).
        File legacy = new File(ctx.getFilesDir(), "pending.json");
        if (legacy.exists()) {
            String payload = readFile(legacy);
            if (payload == null || payload.trim().isEmpty() || postJson(url, token, payload)) {
                legacy.delete();
            } else {
                return false;
            }
        }
        File f = queueFile(ctx);
        if (!f.exists()) return true;
        List<String> lines = new ArrayList<>();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(
                new FileInputStream(f), StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) if (!line.trim().isEmpty()) lines.add(line);
        } catch (Exception e) {
            return false;
        }
        List<String> remaining = new ArrayList<>();
        boolean stopped = false;
        for (String line : lines) {
            if (stopped || !postJson(url, token, line)) {
                stopped = true;
                remaining.add(line);
            }
        }
        if (remaining.isEmpty()) {
            f.delete();
            return true;
        }
        try (FileOutputStream fos = new FileOutputStream(f, false)) {
            for (String line : remaining)
                fos.write((line + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) { }
        return false;
    }

    private static String readFile(File f) {
        try (InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[(int) Math.min(f.length(), 5_000_000)];
            int read = 0;
            while (read < buf.length) {
                int n = in.read(buf, read, buf.length - read);
                if (n < 0) break;
                read += n;
            }
            return new String(buf, 0, read, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    // ---------- HTTP ----------
    /** POST JSON; returns response body on 2xx, null otherwise. */
    static String postJsonForBody(String urlStr, String bearerToken, String payload) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            if (bearerToken != null && !bearerToken.isEmpty())
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setDoOutput(true);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload.getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            InputStream in = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            String body = "";
            if (in != null) {
                try (BufferedReader r = new BufferedReader(
                        new InputStreamReader(in, StandardCharsets.UTF_8))) {
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                    body = sb.toString();
                }
            }
            return code >= 200 && code < 300 ? body : null;
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static boolean postJson(String urlStr, String bearerToken, String payload) {
        return postJsonForBody(urlStr, bearerToken, payload) != null;
    }

    /** Extract a string field from a flat JSON object (join response). */
    static String jsonString(String json, String field) {
        if (json == null) return null;
        String needle = "\"" + field + "\"";
        int i = json.indexOf(needle);
        if (i < 0) return null;
        int colon = json.indexOf(':', i + needle.length());
        if (colon < 0) return null;
        int start = json.indexOf('"', colon);
        if (start < 0) return null;
        StringBuilder sb = new StringBuilder();
        for (int j = start + 1; j < json.length(); j++) {
            char ch = json.charAt(j);
            if (ch == '\\' && j + 1 < json.length()) { sb.append(json.charAt(++j)); continue; }
            if (ch == '"') return sb.toString();
            sb.append(ch);
        }
        return null;
    }

    // ---------- the sync itself ----------
    /**
     * Flush the offline queue, then send office-SIM calls newer than the
     * last-synced timestamp. Safe to call from any thread; serialized.
     */
    static Result sync(Context ctx) {
        try { return syncInner(ctx); }
        catch (Throwable t) {
            return new Result(false, 0, 0,
                    "Sync error: " + t.getClass().getSimpleName());
        }
    }
    private static Result syncInner(Context ctx) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(ctx);
            String base = serverUrl(ctx);
            if (base.isEmpty())
                return new Result(false, 0, queueCount(ctx),
                        "Server URL nai / no server URL set");
            // Field updates retry on every sync, even if the office SIM /
            // call-log permission is not set up yet. Failure is non-fatal.
            flushFieldQueue(ctx);
            String account = p.getString("officeAccount", null);
            if (account == null)
                return new Result(false, 0, queueCount(ctx),
                        "Office SIM select kora nai / office SIM not selected");
            if (!hasPerms(ctx))
                return new Result(false, 0, queueCount(ctx),
                        "Permission nai / call-log permission missing");

            String url = base + "/api/calls";
            String token = staffToken(ctx);

            boolean queueClear = flushQueue(ctx, url, token);

            long lastSynced = p.getLong("lastSyncedTimestamp", 0);
            long since = lastSynced > 0
                    ? lastSynced
                    : System.currentTimeMillis() - FIRST_SYNC_LOOKBACK_MS;
            List<Call> fresh = loadCalls(ctx, account, since, MAX_BATCH);
            if (fresh.isEmpty()) {
                return new Result(queueClear, 0, queueCount(ctx),
                        queueClear ? "Notun call nai / no new calls"
                                   : "Offline queue ekhono pending / queue still pending");
            }
            long maxTs = since;
            for (Call c : fresh) maxTs = Math.max(maxTs, c.timestamp);
            String payload = payloadJson(ctx, account, fresh);
            if (postJson(url, token, payload)) {
                p.edit().putLong("lastSyncedTimestamp", maxTs)
                        .putLong("lastSyncAt", System.currentTimeMillis()).apply();
                return new Result(queueClear, fresh.size(), queueCount(ctx),
                        fresh.size() + " call sync hoyeche / synced");
            }
            // Offline or server down: queue it and still advance the marker,
            // the queued payload is the record now and the server dedupes.
            enqueue(ctx, payload);
            p.edit().putLong("lastSyncedTimestamp", maxTs).apply();
            return new Result(false, 0, queueCount(ctx),
                    "Sync hoy nai — offline queue te rakha holo / queued offline");
        }
    }
}
