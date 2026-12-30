package com.callproof.bd;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Re-arm background sync after reboot (periodic job is persisted, but
 *  re-scheduling is cheap insurance on OEM ROMs that drop jobs). */
public class BootReceiver extends BroadcastReceiver {

    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(action)
                || "android.intent.action.QUICKBOOT_POWERON".equals(action)) {
            SyncEngine.schedulePeriodic(context);
            if (SyncEngine.isJoined(context)) SyncEngine.scheduleAfterCall(context);
        }
    }
}
