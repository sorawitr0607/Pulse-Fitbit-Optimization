package io.github.adityaongit.pulse;

import android.app.job.JobParameters;
import android.app.job.JobService;

/** Periodic background JobService that checks the user's self-hosted Pulse server for pending alerts. */
public class PulsePushJobService extends JobService {

    @Override
    public boolean onStartJob(JobParameters params) {
        PulseNotifier.pollNowAsync(getApplicationContext(), () -> jobFinished(params, false));
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }
}
