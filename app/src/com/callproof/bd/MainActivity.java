package com.callproof.bd;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.CallLog;
import android.provider.Settings;
import android.telecom.PhoneAccount;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * CallProof BD pilot — companion app. Does NOT replace the dialer.
 * Reads the call log, filters to the user-selected office SIM account only,
 * and syncs/exports that slice as JSON. Personal-SIM calls are never shown,
 * exported or sent: the filter is applied at query time.
 *
 * Pilot additions: workspace join (server URL + invite code -> staff token),
 * background sync (15-min periodic job + sync shortly after a call ends +
 * boot re-arm, see SyncEngine), offline queue with retry, and battery /
 * OEM autostart guidance so background sync survives aggressive ROMs.
 */
public class MainActivity extends Activity {

    // Design tokens — same values as dashboard index.html :root
    static final int NAVY = Color.parseColor("#0F2B46");
    static final int CREAM = Color.parseColor("#FAF6EE");
    static final int TEAL = Color.parseColor("#0E7C7B");
    static final int GREEN = Color.parseColor("#1F7A4D");
    static final int GREEN_BG = Color.parseColor("#E3F2E9");
    static final int RED = Color.parseColor("#B3261E");
    static final int RED_BG = Color.parseColor("#FBE9E7");
    static final int AMBER = Color.parseColor("#8A5A00");
    static final int AMBER_BG = Color.parseColor("#FBF0D9");
    static final int GRAY_BG = Color.parseColor("#EAF0F5");
    static final int INK = Color.parseColor("#1D2B38");
    static final int MUTED = Color.parseColor("#4E6070");
    static final int LINE = Color.parseColor("#E4DCC8");
    static final int REQ_PERMS = 42;

    SharedPreferences prefs;
    LinearLayout root;
    TextView statusView, joinStatusView, bgStatusView;
    TextView statTotal, statMissed, statTalk;
    LinearLayout callsList;
    RadioGroup simGroup;
    EditText serverField, inviteField;
    final List<SyncEngine.Call> currentCalls = new ArrayList<>();

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        // Record any crash so the next launch can show it on screen
        // instead of dying silently (pilot phones have no logcat access).
        final Thread.UncaughtExceptionHandler prev =
                Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, err) -> {
            try {
                getSharedPreferences(SyncEngine.PREFS, MODE_PRIVATE).edit()
                        .putString("lastCrash", err.getClass().getSimpleName()
                                + ": " + String.valueOf(err.getMessage())).apply();
            } catch (Throwable ignored) { }
            if (prev != null) prev.uncaughtException(thread, err);
        });
        prefs = getSharedPreferences(SyncEngine.PREFS, MODE_PRIVATE);
        try {
            buildUi();
        } catch (Throwable t) {
            // Last-resort UI: never crash at launch without a message.
            TextView tv = new TextView(this);
            tv.setText("CallProof BD khulte problem hocche. Screenshot pathan.\n"
                    + "Could not start. Please screenshot this:\n"
                    + t.getClass().getSimpleName() + ": " + t.getMessage());
            tv.setPadding(dp(24), dp(24), dp(24), dp(24));
            setContentView(tv);
            return;
        }
        try { SyncEngine.schedulePeriodic(this); } catch (Throwable ignored) { }
        refresh();
        String lastCrash = prefs.getString("lastCrash", "");
        if (lastCrash != null && !lastCrash.isEmpty() && statusView != null) {
            statusView.setText("⚠ Ager bar app bondho hoyechilo / last crash: "
                    + lastCrash + "\nEi screenshot ta pathale fix kora jabe."
                    + "\n" + statusView.getText());
            prefs.edit().remove("lastCrash").apply();
        }
    }

    @Override protected void onResume() {
        super.onResume();
        if (bgStatusView != null) refreshBackgroundStatus();
    }

    // ---------- UI ----------
    LinearLayout col() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setPadding(dp(16), dp(12), dp(16), dp(12));
        return l;
    }
    int dp(int v) { return (int) (v * getResources().getDisplayMetrics().density); }

    TextView text(String s, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s); t.setTextSize(sp); t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }
    Button button(String s, int bg) {
        Button btn = new Button(this);
        btn.setText(s); btn.setTextColor(Color.WHITE); btn.setAllCaps(false);
        btn.setTextSize(15); btn.setTypeface(Typeface.DEFAULT_BOLD);
        GradientDrawable g = new GradientDrawable();
        g.setColor(bg); g.setCornerRadius(dp(12));
        btn.setBackground(g);
        btn.setElevation(dp(2));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        p.setMargins(0, dp(5), 0, dp(5));
        btn.setLayoutParams(p);
        return btn;
    }
    EditText field(String hint) {
        EditText e = new EditText(this);
        e.setHint(hint); e.setSingleLine(true); e.setTextSize(15);
        e.setTextColor(INK); e.setHintTextColor(MUTED);
        GradientDrawable g = new GradientDrawable();
        g.setColor(Color.WHITE); g.setCornerRadius(dp(11));
        g.setStroke(dp(1), Color.parseColor("#CBBFA3"));
        e.setBackground(g);
        e.setPadding(dp(14), dp(13), dp(14), dp(13));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        p.setMargins(0, dp(5), 0, dp(5));
        e.setLayoutParams(p);
        return e;
    }
    TextView sectionTitle(String s) {
        TextView t = text(s, 16, NAVY, true);
        t.setPadding(0, 0, 0, dp(6));
        return t;
    }
    LinearLayout statCard(String label, int valueColor) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable g = new GradientDrawable();
        g.setColor(Color.WHITE); g.setCornerRadius(dp(16));
        g.setStroke(dp(1), LINE);
        c.setBackground(g); c.setElevation(dp(1));
        c.setPadding(dp(12), dp(12), dp(12), dp(12));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        p.setMargins(dp(4), dp(6), dp(4), dp(6));
        c.setLayoutParams(p);
        c.addView(text(label, 12, MUTED, true));
        TextView v = text("-", 24, valueColor, true);
        c.addView(v);
        c.setTag(v);
        return c;
    }
    View card(View child) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable g = new GradientDrawable();
        g.setColor(Color.WHITE); g.setCornerRadius(dp(16));
        g.setStroke(dp(1), LINE);
        c.setBackground(g); c.setElevation(dp(1));
        c.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        p.setMargins(0, dp(6), 0, dp(6));
        c.setLayoutParams(p);
        c.addView(child);
        return c;
    }

    void buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(CREAM);
        root = col();
        scroll.addView(root);
        setContentView(scroll);

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable hg = new GradientDrawable();
        hg.setColor(NAVY); hg.setCornerRadius(dp(18));
        header.setBackground(hg); header.setElevation(dp(2));
        header.setPadding(dp(18), dp(18), dp(18), dp(18));
        LinearLayout.LayoutParams hp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hp.setMargins(0, dp(4), 0, dp(8));
        header.setLayoutParams(hp);
        header.addView(text("CallProof BD", 27, Color.WHITE, true));
        header.addView(text("Office SIM call proof · অফিস SIM-এর কল প্রমাণ", 14,
                Color.parseColor("#C9D6E2"), false));
        header.addView(text("Pilot 0.3.1 · missed call jeno hariye na jay", 12,
                Color.parseColor("#8FB3CC"), false));
        root.addView(header);

        LinearLayout privacy = col(); privacy.setPadding(0,0,0,0);
        privacy.addView(sectionTitle("Privacy / গোপনীয়তা"));
        privacy.addView(text(
            "Sudhu apni je SIM ta \"office\" hishebe select korben, shei SIM er call e ekhane dekhabe ar sync hobe. "
          + "Personal SIM er call pora, dekhano ba pathano — konotai hoy na.\n"
          + "Only calls on the SIM you select as \"office\" are shown or sent. Personal-SIM calls are never read, shown or sent.",
            13, MUTED, false));
        root.addView(card(privacy));

        statusView = text("", 13, NAVY, false);
        root.addView(card(statusView));

        Button permBtn = button("Permission din / Grant call-log permission", NAVY);
        permBtn.setOnClickListener(v -> requestPerms());
        root.addView(permBtn);

        LinearLayout simBox = col(); simBox.setPadding(0,0,0,0);
        simBox.addView(sectionTitle("Office SIM select korun / Pick office SIM"));
        simGroup = new RadioGroup(this);
        simBox.addView(simGroup);
        root.addView(card(simBox));

        LinearLayout statsRow = new LinearLayout(this);
        statsRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout cTotal = statCard("TOTAL CALLS", NAVY);
        LinearLayout cMissed = statCard("MISSED", RED);
        LinearLayout cTalk = statCard("TALK TIME", GREEN);
        statTotal = (TextView) cTotal.getTag();
        statMissed = (TextView) cMissed.getTag();
        statTalk = (TextView) cTalk.getTag();
        statsRow.addView(cTotal); statsRow.addView(cMissed); statsRow.addView(cTalk);
        root.addView(statsRow);

        // ---- workspace join + sync ----
        LinearLayout syncBox = col(); syncBox.setPadding(0,0,0,0);
        syncBox.addView(sectionTitle("Workspace join + sync"));
        joinStatusView = text("", 13, MUTED, false);
        syncBox.addView(joinStatusView);
        serverField = field("Server URL, jemon https://sync.example.com");
        serverField.setText(SyncEngine.serverUrl(this));
        syncBox.addView(serverField);
        inviteField = field("Invite code (manager diben / from your manager)");
        syncBox.addView(inviteField);
        Button joinBtn = button("Join korun / Join workspace", NAVY);
        joinBtn.setOnClickListener(v -> joinWorkspace());
        syncBox.addView(joinBtn);
        Button syncBtn = button("Sync now / এখন sync করুন", TEAL);
        syncBtn.setOnClickListener(v -> syncNow());
        syncBox.addView(syncBtn);
        Button exportBtn = button("Export JSON (share / copy)", NAVY);
        exportBtn.setOnClickListener(v -> exportJson());
        syncBox.addView(exportBtn);
        Button refreshBtn = button("Refresh / আবার দেখুন", MUTED);
        refreshBtn.setOnClickListener(v -> refresh());
        syncBox.addView(refreshBtn);
        root.addView(card(syncBox));

        // ---- background sync reliability ----
        LinearLayout bgBox = col(); bgBox.setPadding(0,0,0,0);
        bgBox.addView(sectionTitle("Background sync thik rakha / Keep background sync alive"));
        bgStatusView = text("", 13, MUTED, false);
        bgBox.addView(bgStatusView);
        Button batteryBtn = button("Battery restriction off korun / Allow unrestricted battery", NAVY);
        batteryBtn.setOnClickListener(v -> requestBatteryExemption());
        bgBox.addView(batteryBtn);
        bgBox.addView(text(
            "App ta proti 15 minute e nije nije sync kore, ar call shesh hole kichu second poreo sync kore. "
          + "Kintu kichu phone (Xiaomi, Oppo, Vivo, Realme, Samsung) battery bachate background app bondho kore dey. "
          + "Sync miss hole niche brand onujayi setting ta on korun:\n"
          + "• Xiaomi/Redmi: Settings → Apps → CallProof BD → Autostart ON; Battery saver → No restrictions.\n"
          + "• Oppo/Realme: Settings → Battery → CallProof BD → Allow background activity; App management → Autostart ON.\n"
          + "• Vivo: Settings → Battery → Background power consumption → CallProof BD allow; iManager → Autostart ON.\n"
          + "• Samsung: Settings → Battery → Background usage limits → Never sleeping apps → CallProof BD add korun.\n"
          + "• Shob phone: Recent apps e CallProof BD lock kore rakhle bhalo hoy.\n\n"
          + "The app syncs by itself every 15 minutes and shortly after a call ends. Some phones "
          + "(Xiaomi, Oppo, Vivo, Realme, Samsung) kill background apps to save battery. If syncs are "
          + "missed, turn on Autostart / unrestricted battery for CallProof BD in the settings above, "
          + "and lock the app in Recent apps.",
            13, MUTED, false));
        root.addView(card(bgBox));

        LinearLayout callsBox = col(); callsBox.setPadding(0,0,0,0);
        callsBox.addView(sectionTitle("Last 50 office-SIM calls / শেষ ৫০টি অফিস কল"));
        callsList = new LinearLayout(this);
        callsList.setOrientation(LinearLayout.VERTICAL);
        callsBox.addView(callsList);
        root.addView(card(callsBox));
    }

    // ---------- Permissions ----------
    boolean hasPerms() { return SyncEngine.hasPerms(this); }
    void requestPerms() {
        requestPermissions(new String[]{
            Manifest.permission.READ_CALL_LOG,
            Manifest.permission.READ_PHONE_STATE}, REQ_PERMS);
    }
    @Override public void onRequestPermissionsResult(int code, String[] p, int[] r) {
        super.onRequestPermissionsResult(code, p, r);
        refresh();
    }

    // ---------- Battery exemption ----------
    boolean batteryExempt() {
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
    }
    void requestBatteryExemption() {
        if (batteryExempt()) {
            toast("Battery restriction agei off ache / already unrestricted");
            return;
        }
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName()));
            startActivity(i);
        } catch (Exception e) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Exception ignored) {
                toast("Settings theke battery restriction off korun / turn it off in Settings");
            }
        }
    }
    void refreshBackgroundStatus() {
        if (bgStatusView == null || prefs == null) return;
        long lastSyncAt = prefs.getLong("lastSyncAt", 0);
        String last = lastSyncAt > 0
                ? new SimpleDateFormat("dd MMM hh:mm a", Locale.US).format(new Date(lastSyncAt))
                : "ekhono hoy nai / never";
        int queued = SyncEngine.queueCount(this);
        bgStatusView.setText(
            (batteryExempt()
                ? "✅ Battery restriction off ache. / Battery unrestricted."
                : "⚠ Battery restriction on ache — background sync deri hote pare. Nicher button diye off korun."
                  + " / Battery restricted — background sync may be delayed. Use the button below.")
            + "\nLast sync: " + last
            + (queued > 0 ? "\n⏳ Offline queue: " + queued + " batch pending." : ""));
    }

    // ---------- Data ----------
    /** accountId -> human label, from TelecomManager + distinct ids in call log. */
    Map<String, String> discoverAccounts() {
        Map<String, String> map = new LinkedHashMap<>();
        try {
            TelecomManager tm = (TelecomManager) getSystemService(Context.TELECOM_SERVICE);
            if (tm != null) {
                java.util.List<PhoneAccountHandle> handles =
                        tm.getCallCapablePhoneAccounts();
                if (handles != null) for (PhoneAccountHandle h : handles) {
                    if (h == null || h.getId() == null) continue;
                    PhoneAccount acc = null;
                    try { acc = tm.getPhoneAccount(h); } catch (Throwable ignored) { }
                    String label = acc != null && acc.getLabel() != null
                            ? acc.getLabel().toString() : h.getId();
                    map.put(h.getId(), label);
                }
            }
        } catch (Throwable ignored) { }
        if (hasPerms()) {
            try (Cursor c = getContentResolver().query(CallLog.Calls.CONTENT_URI,
                    new String[]{CallLog.Calls.PHONE_ACCOUNT_ID}, null, null,
                    CallLog.Calls.DATE + " DESC")) {
                if (c != null) {
                    int idx = c.getColumnIndex(CallLog.Calls.PHONE_ACCOUNT_ID);
                    int scanned = 0;
                    while (c.moveToNext() && scanned++ < 500) {
                        String id = idx >= 0 ? c.getString(idx) : null;
                        if (id != null && !id.isEmpty() && !map.containsKey(id))
                            map.put(id, "SIM account …" + SyncEngine.tail(id));
                    }
                }
            } catch (Throwable ignored) { }
        }
        return map;
    }

    String officeAccount() { return prefs.getString("officeAccount", null); }

    void refresh() {
        try { refreshInner(); }
        catch (Throwable t) {
            if (statusView != null) statusView.setText(
                "⚠ Data porte problem hocche, app bondho hobe na. Screenshot pathan.\n"
                + "Could not load data (app stays open). Please screenshot:\n"
                + t.getClass().getSimpleName() + ": " + t.getMessage());
            setStats(0, 0, 0);
            showEmptyCalls("Data load hoy nai / data did not load.");
        }
    }

    void refreshInner() {
        refreshJoinStatus();
        refreshBackgroundStatus();
        if (!hasPerms()) {
            statusView.setText("⚠ Permission ekhono dewa hoy nai. Uporer button e tap kore call-log permission din.\n"
                + "Permission not granted yet — tap the button above.");
            setStats(0, 0, 0);
            showEmptyCalls("Permission dile ekhane office-SIM call dekhabe.\nGrant permission to see office-SIM calls here.");
            return;
        }
        Map<String, String> accounts = discoverAccounts();
        String selected = officeAccount();
        simGroup.removeAllViews();
        if (accounts.isEmpty()) {
            TextView t = text("Kono SIM account pawa jay nai. Ekta call kore Refresh din.\nNo SIM account found yet — make one call, then Refresh.", 13, RED, false);
            simGroup.addView(t);
        }
        for (Map.Entry<String, String> e : accounts.entrySet()) {
            RadioButton rb = new RadioButton(this);
            rb.setText(e.getValue() + "  (…" + SyncEngine.tail(e.getKey()) + ")");
            rb.setTextColor(NAVY);
            rb.setChecked(e.getKey().equals(selected));
            final String id = e.getKey();
            rb.setOnClickListener(v -> {
                prefs.edit().putString("officeAccount", id).apply();
                refresh();
            });
            simGroup.addView(rb);
        }
        if (selected == null) {
            statusView.setText("Office SIM select korun — tarpor call dekhabe.\nPick your office SIM above to see its calls.");
            setStats(0, 0, 0);
            showEmptyCalls("Office SIM select korle call dekhabe.\nPick your office SIM to see calls.");
            currentCalls.clear();
            return;
        }
        currentCalls.clear();
        currentCalls.addAll(SyncEngine.loadCalls(this, selected, 0, 50));
        int missed = 0, talk = 0;
        for (SyncEngine.Call c : currentCalls) {
            if ("missed".equals(c.type)) missed++;
            talk += c.durationSec;
        }
        statusView.setText("✅ Office SIM selected. Personal SIM track hocche na.\nOffice SIM selected. Personal SIM is not tracked."
            + pendingNote());
        setStats(currentCalls.size(), missed, talk);
        renderCallRows();
    }

    void setStats(int total, int missed, int talkSec) {
        if (statTotal == null) return;
        statTotal.setText(String.valueOf(total));
        statMissed.setText(String.valueOf(missed));
        statTalk.setText((talkSec / 60) + "m " + (talkSec % 60) + "s");
    }
    void showEmptyCalls(String msg) {
        if (callsList == null) return;
        callsList.removeAllViews();
        TextView t = text(msg, 13, MUTED, false);
        t.setPadding(0, dp(6), 0, dp(6));
        callsList.addView(t);
    }
    void renderCallRows() {
        if (callsList == null) return;
        callsList.removeAllViews();
        if (currentCalls.isEmpty()) {
            showEmptyCalls("Ei SIM e kono call log nai.\nNo calls logged on this SIM yet.");
            return;
        }
        SimpleDateFormat fmt = new SimpleDateFormat("dd MMM, hh:mm a", Locale.US);
        boolean first = true;
        for (SyncEngine.Call c : currentCalls) {
            if (!first) {
                View div = new View(this);
                div.setBackgroundColor(LINE);
                div.setLayoutParams(new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));
                callsList.addView(div);
            }
            first = false;
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.VERTICAL);
            row.setPadding(0, dp(10), 0, dp(10));
            LinearLayout top = new LinearLayout(this);
            top.setOrientation(LinearLayout.HORIZONTAL);
            top.setGravity(android.view.Gravity.CENTER_VERTICAL);
            TextView num = text(c.number + (c.name.isEmpty() ? "" : "  (" + c.name + ")"),
                    16, INK, true);
            num.setLayoutParams(new LinearLayout.LayoutParams(0,
                    ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            top.addView(num);
            String type = c.type == null ? "other" : c.type;
            int fg = type.equals("missed") ? RED
                    : type.equals("incoming") ? GREEN
                    : type.equals("outgoing") ? NAVY : AMBER;
            int bg = type.equals("missed") ? RED_BG
                    : type.equals("incoming") ? GREEN_BG
                    : type.equals("outgoing") ? GRAY_BG : AMBER_BG;
            TextView chip = text(type, 12, fg, true);
            GradientDrawable cg = new GradientDrawable();
            cg.setColor(bg); cg.setCornerRadius(dp(999));
            chip.setBackground(cg);
            chip.setPadding(dp(10), dp(3), dp(10), dp(3));
            top.addView(chip);
            row.addView(top);
            row.addView(text(fmt.format(new Date(c.timestamp)) + "  ·  "
                    + (c.durationSec >= 60
                        ? (c.durationSec / 60) + "m " + (c.durationSec % 60) + "s"
                        : c.durationSec + "s"),
                    13, MUTED, false));
            callsList.addView(row);
        }
    }

    String pendingNote() {
        int queued = SyncEngine.queueCount(this);
        return queued > 0
            ? "\n⏳ " + queued + " batch offline queue te ache. Sync now dile pathabe."
            : "";
    }

    void refreshJoinStatus() {
        if (joinStatusView == null || prefs == null) return;
        String staffName = prefs.getString("staffName", "");
        if (SyncEngine.isJoined(this)) {
            joinStatusView.setText("✅ Workspace e join kora ache"
                + (staffName.isEmpty() ? "" : " — " + staffName)
                + ".\nJoined. Background sync on (15 min + call shesh hole).");
        } else {
            joinStatusView.setText("Manager er dewa server URL ar invite code diye join korun. "
                + "Join na korle sync hobe na (export tokhono cholbe).\n"
                + "Join with the server URL and invite code from your manager. "
                + "Without joining, sync is off (export still works).");
        }
    }

    // ---------- Join / sync / export ----------
    void joinWorkspace() {
        final String base = SyncEngine.normalizeBase(serverField.getText().toString());
        final String code = inviteField.getText().toString().trim();
        if (base.isEmpty()) { toast("Server URL din / enter the server URL"); return; }
        if (code.isEmpty()) { toast("Invite code din / enter the invite code"); return; }
        toast("Join hocche… / joining…");
        new Thread(() -> {
            String body = SyncEngine.postJsonForBody(base + "/api/join", null,
                    "{\"code\":\"" + SyncEngine.esc(code) + "\"}");
            String token = SyncEngine.jsonString(body, "staffToken");
            String workspaceId = SyncEngine.jsonString(body, "workspaceId");
            String staffName = SyncEngine.jsonString(body, "staffName");
            runOnUiThread(() -> {
                if (token == null || token.isEmpty()) {
                    toast("❌ Join hoy nai — URL/code check korun / join failed, check URL and code");
                    return;
                }
                prefs.edit()
                        .putString("serverUrl", base)
                        .putString("staffToken", token)
                        .putString("workspaceId", workspaceId == null ? "" : workspaceId)
                        .putString("staffName", staffName == null ? "" : staffName)
                        .apply();
                inviteField.setText("");
                SyncEngine.schedulePeriodic(this);
                toast("✅ Join hoyeche / joined" + (staffName == null ? "" : " — " + staffName));
                refresh();
                syncNow();
            });
        }).start();
    }

    void syncNow() {
        final String base = SyncEngine.normalizeBase(serverField.getText().toString());
        if (!base.isEmpty()) prefs.edit().putString("serverUrl", base).apply();
        if (SyncEngine.serverUrl(this).isEmpty()) {
            toast("Server URL din / enter the server URL first");
            return;
        }
        if (!SyncEngine.isJoined(this)) {
            toast("Age workspace e join korun / join the workspace first");
            return;
        }
        toast("Sync hocche… / syncing…");
        new Thread(() -> {
            SyncEngine.Result r = SyncEngine.sync(getApplicationContext());
            runOnUiThread(() -> {
                toast((r.ok ? "✅ " : "⚠ ") + r.message);
                refresh();
            });
        }).start();
    }

    void exportJson() {
        if (currentCalls.isEmpty()) { toast("Export korar moto call nai / nothing to export"); return; }
        String json = SyncEngine.payloadJson(this, officeAccount(), currentCalls);
        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("callproof", json));
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("text/plain");
        send.putExtra(Intent.EXTRA_SUBJECT, "CallProof BD export");
        send.putExtra(Intent.EXTRA_TEXT, json);
        startActivity(Intent.createChooser(send, "Export JSON"));
        toast("JSON clipboard eo copy hoyeche / also copied to clipboard");
    }

    void toast(String s) { Toast.makeText(this, s, Toast.LENGTH_LONG).show(); }
}
