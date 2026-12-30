package com.callproof.bd;

import android.app.job.JobParameters;
import android.app.job.JobService;

/**
 * Background sync job. Scheduled periodically (15 min) and as a one-off
 * shortly after a call ends. No foreground service: JobScheduler is enough
 * for a short call-log read + one HTTP post, and it is kinder to battery.
 */
public class SyncJobService extends JobService {

    @Override public boolean onStartJob(final JobParameters params) {
        new Thread(() -> {
            SyncEngine.Result r = SyncEngine.sync(getApplicationContext());
            // Ask for a retry only when something is still queued.
            jobFinished(params, !r.ok && r.queued > 0);
        }).start();
        return true; // work continues on the thread above
    }

    @Override public boolean onStopJob(JobParameters params) {
        return true; // reschedule if the system stops us early
    }
}
