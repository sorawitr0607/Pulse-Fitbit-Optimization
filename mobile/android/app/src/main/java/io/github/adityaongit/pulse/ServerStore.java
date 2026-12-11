package io.github.adityaongit.pulse;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.Nullable;
import java.net.URI;
import java.util.Locale;

final class ServerStore {

    private static final String PREFS = "pulse_shell";
    private static final String KEY_URL = "server_url";
    private static final String KEY_PICK = "show_picker";
    private static final String KEY_PUSH_TOKEN = "push_token";
    private static final String KEY_PUSH_ASKED = "push_asked";
    // Sign-in hosts a Pulse server may sit behind (Cloudflare Access); every other host opens in the browser.
    private static final String AUTH_HOST_SUFFIX = ".cloudflareaccess.com";

    private ServerStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    @Nullable
    static String url(Context context) {
        return origin(prefs(context).getString(KEY_URL, null));
    }

    static void save(Context context, String origin) {
        SharedPreferences p = prefs(context);
        String prev = origin(p.getString(KEY_URL, null));
        SharedPreferences.Editor ed = p.edit().putString(KEY_URL, origin).remove(KEY_PICK);
        if (prev != null && !prev.equals(origin)) ed.remove(KEY_PUSH_TOKEN);
        ed.apply();
    }

    static void requestPicker(Context context) {
        prefs(context).edit().putBoolean(KEY_PICK, true).apply();
    }

    @Nullable
    static String pushToken(Context context) {
        String token = prefs(context).getString(KEY_PUSH_TOKEN, null);
        return token != null && !token.isEmpty() ? token : null;
    }

    static void savePushToken(Context context, String token) {
        prefs(context).edit().putString(KEY_PUSH_TOKEN, token).apply();
    }

    static void clearPushToken(Context context) {
        prefs(context).edit().remove(KEY_PUSH_TOKEN).apply();
    }

    static boolean pushPermissionAsked(Context context) {
        return prefs(context).getBoolean(KEY_PUSH_ASKED, false);
    }

    static void markPushPermissionAsked(Context context) {
        prefs(context).edit().putBoolean(KEY_PUSH_ASKED, true).apply();
    }

    /** The server to open at launch, or null for the bundled picker (none saved, or one was asked for). */
    @Nullable
    static String launchUrl(Context context) {
        SharedPreferences prefs = prefs(context);
        if (prefs.getBoolean(KEY_PICK, false)) {
            prefs.edit().remove(KEY_PICK).apply();
            return null;
        }
        return url(context);
    }

    /** The https origin of `raw` as scheme://host[:port]/, or null. The trailing slash keeps prefix checks to this host. */
    @Nullable
    static String origin(@Nullable String raw) {
        if (raw == null) return null;
        URI uri;
        try {
            uri = new URI(raw.trim());
        } catch (Exception ex) {
            return null;
        }
        String host = uri.getHost();
        if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null || host.isEmpty()) return null;
        int port = uri.getPort();
        return "https://" + host.toLowerCase(Locale.ROOT) + (port == -1 || port == 443 ? "" : ":" + port) + "/";
    }

    /** Origin rule without trailing slash, for WebViewCompat.addWebMessageListener allowedOriginRules. */
    @Nullable
    static String originRule(@Nullable String raw) {
        String o = origin(raw);
        return o == null ? null : o.substring(0, o.length() - 1);
    }

    /** Resolves a relative notification path (e.g. /coach?brief=1) onto the saved server origin; rejects external URLs. */
    @Nullable
    static String resolvePushTarget(@Nullable String serverOrigin, @Nullable String path) {
        String o = origin(serverOrigin);
        if (o == null) return null;
        if (path == null || path.isEmpty() || !path.startsWith("/") || path.startsWith("//") || path.contains("\\")) {
            return o;
        }
        return o.substring(0, o.length() - 1) + path;
    }

    /** Whether `url` loads in the app's WebView: the server itself (same scheme, host and port) or its sign-in proxy. */
    static boolean opensInApp(String server, String url) {
        String origin = origin(url);
        if (origin == null) return false;
        if (origin.equals(server)) return true;
        String host = URI.create(origin).getHost();
        return host.endsWith(AUTH_HOST_SUFFIX);
    }
}
