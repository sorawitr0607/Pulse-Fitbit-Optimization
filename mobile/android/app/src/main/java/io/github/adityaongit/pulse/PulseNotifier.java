package io.github.adityaongit.pulse;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Self-hosted Android notifications without Firebase: polls GET <server>/push/mobile with a per-device bearer token
 * via Android JobScheduler (every 15 min) and on app resume, then posts native NotificationCompat alerts.
 */
final class PulseNotifier {

    private static final String TAG = "PulseNotifier";
    static final String CHANNEL_ID = "pulse_alerts";
    static final String EXTRA_PUSH_PATH = "io.github.adityaongit.pulse.PUSH_PATH";
    private static final int JOB_ID = 0x50554C53;
    private static final long POLL_INTERVAL_MS = 15L * 60L * 1000L;
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();

    private PulseNotifier() {}

    static boolean hasPermission(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    static boolean isEnabledInOs(Context context) {
        return hasPermission(context) && NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Pulse Alerts", NotificationManager.IMPORTANCE_DEFAULT);
        ch.setDescription("Morning brief, Recovery ready, workout debriefs, Health Monitor alerts, and sync issues.");
        nm.createNotificationChannel(ch);
    }

    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        JobInfo info = new JobInfo.Builder(JOB_ID, new ComponentName(context, PulsePushJobService.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPeriodic(POLL_INTERVAL_MS)
            .setPersisted(true)
            .build();
        scheduler.schedule(info);
    }

    static void ensureScheduled(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        if (scheduler.getPendingJob(JOB_ID) == null) schedule(context);
    }

    static void cancel(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler != null) scheduler.cancel(JOB_ID);
    }

    static void pollNowAsync(Context context) {
        Context app = context.getApplicationContext();
        EXECUTOR.execute(() -> pollNow(app));
    }

    static void pollNowAsync(Context context, Runnable onDone) {
        Context app = context.getApplicationContext();
        EXECUTOR.execute(() -> {
            try {
                pollNow(app);
            } finally {
                onDone.run();
            }
        });
    }

    @SuppressLint("MissingPermission")
    static void pollNow(Context context) {
        String server = ServerStore.url(context);
        String token = ServerStore.pushToken(context);
        if (server == null || token == null || !isEnabledInOs(context)) return;

        HttpURLConnection conn = null;
        try {
            URL url = new URL(server + "push/mobile");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(10_000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");
            int code = conn.getResponseCode();
            if (code == 401 || code == 403) {
                ServerStore.clearPushToken(context);
                cancel(context);
                return;
            }
            if (code != 200) return;

            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            JSONObject root = new JSONObject(sb.toString());
            JSONArray items = root.optJSONArray("items");
            if (items == null || items.length() == 0) return;

            ensureChannel(context);
            NotificationManagerCompat nm = NotificationManagerCompat.from(context);
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item == null) continue;
                String title = item.optString("title", "Pulse");
                String body = item.optString("body", "");
                String path = item.optString("url", "/");
                String tag = item.optString("tag", "pulse-" + item.optInt("id", i));
                int notifId = (tag.hashCode() & 0x7fffffff);

                Intent open = new Intent(context, MainActivity.class);
                open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                open.putExtra(EXTRA_PUSH_PATH, path);
                PendingIntent pi = PendingIntent.getActivity(
                    context,
                    notifId,
                    open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );

                NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                    .setAutoCancel(true)
                    .setContentIntent(pi);

                if (hasPermission(context)) {
                    nm.notify(tag, notifId, builder.build());
                }
            }
        } catch (Exception ex) {
            Log.w(TAG, "Background poll failed: " + ex.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
