package com.callproof.bd;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.telephony.TelephonyManager;

/**
 * After a call ends (phone back to IDLE), schedule a sync about 20 seconds
 * later so the call-log row exists before we read it. This is what makes a
 * missed call reach the manager quickly instead of at the next 15-minute
 * periodic job. Note: some OEM battery managers still delay background
 * work; the periodic job is the backbone and this is the fast path.
 */
public class PhoneStateReceiver extends BroadcastReceiver {

    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String state = intent.getStringExtra(TelephonyManager.EXTRA_STATE);
        if (TelephonyManager.EXTRA_STATE_IDLE.equals(state)
                && SyncEngine.isJoined(context)) {
            SyncEngine.scheduleAfterCall(context);
        }
    }
}
