package io.github.adityaongit.pulse;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.ActivityCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import java.util.Collections;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    static final String ACTION_CHANGE_SERVER = "io.github.adityaongit.pulse.CHANGE_SERVER";
    private static final int REQ_POST_NOTIFICATIONS = 4201;

    private String serverUrl;
    @Nullable
    private JavaScriptReplyProxy pendingPermissionReply;
    @Nullable
    private String pendingPermissionId;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(PulseServerPlugin.class);
        // BridgeActivity replays the launch intent through onNewIntent, so the shortcut's action is consumed here first.
        if (ACTION_CHANGE_SERVER.equals(getIntent().getAction())) {
            ServerStore.requestPicker(this);
            setIntent(new Intent(Intent.ACTION_MAIN).setClass(this, MainActivity.class));
        }
        String server = ServerStore.launchUrl(this);
        this.serverUrl = server;
        super.onCreate(savedInstanceState);
        if (bridge == null) return;
        ShellWebViewClient client = new ShellWebViewClient(bridge, server);
        bridge.setWebViewClient(client);
        WebView webView = bridge.getWebView();
        if (server != null) {
            // Without the origin-scoped message listener, Capacitor falls back to a JavaScript interface every page
            // can call, so the server would reach native plugins. Refuse rather than load it.
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                attachNativePushBridge(webView, server);
                String target = intentTargetUrl(getIntent(), server);
                webView.loadUrl(target != null ? target : server);
            } else {
                webView.loadUrl(bridge.getLocalUrl() + "/error.html?reason=webview");
            }
        }
        // Back walks the server's history like the browser; at its start, or on a bundled page, the app goes to the background.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView.canGoBack() && !client.isLocal(webView.getUrl())) webView.goBack();
                else moveTaskToBack(true);
            }
        });
    }

    @Override
    public void onResume() {
        super.onResume();
        if (serverUrl != null && ServerStore.pushToken(this) != null) {
            try {
                PulseNotifier.ensureChannel(this);
                PulseNotifier.ensureScheduled(this);
            } catch (Exception ex) {
                android.util.Log.w("PulseNotifier", "Schedule failed: " + ex.getMessage());
            }
            PulseNotifier.pollNowAsync(this);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (ACTION_CHANGE_SERVER.equals(intent.getAction())) {
            ServerStore.requestPicker(this);
            recreate();
            return;
        }
        String target = intentTargetUrl(intent, serverUrl);
        if (target != null && bridge != null && bridge.getWebView() != null) {
            bridge.getWebView().loadUrl(target);
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_POST_NOTIFICATIONS) return;
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        JavaScriptReplyProxy reply = pendingPermissionReply;
        String id = pendingPermissionId;
        pendingPermissionReply = null;
        pendingPermissionId = null;
        if (reply != null && id != null) {
            sendReply(reply, jsonObj("id", id, "status", granted ? "granted" : "denied"));
        }
    }

    /**
     * Origin-locked message bridge strictly for notifications on the user's saved Pulse server origin.
     * Gives no access to Capacitor plugins, filesystem, or third-party hosts.
     */
    private void attachNativePushBridge(WebView webView, String server) {
        String rule = ServerStore.originRule(server);
        if (rule == null) return;
        WebViewCompat.addWebMessageListener(
            webView,
            "PulseNativePush",
            Collections.singleton(rule),
            (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                if (!isMainFrame) return;
                String raw = message.getData();
                if (raw == null) return;
                try {
                    JSONObject req = new JSONObject(raw);
                    String id = req.optString("id", "");
                    String action = req.optString("action", "");
                    switch (action) {
                        case "status" -> {
                            String token = ServerStore.pushToken(this);
                            boolean enabledOs = PulseNotifier.isEnabledInOs(this);
                            String perm;
                            if (enabledOs) {
                                perm = "granted";
                            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                boolean asked = ServerStore.pushPermissionAsked(this);
                                boolean rationale = ActivityCompat.shouldShowRequestPermissionRationale(this, Manifest.permission.POST_NOTIFICATIONS);
                                perm = asked && !rationale ? "denied" : "prompt";
                            } else {
                                perm = "denied";
                            }
                            JSONObject out = new JSONObject();
                            out.put("id", id);
                            out.put("enabled", token != null && enabledOs);
                            out.put("permission", perm);
                            out.put("token", token != null ? token : JSONObject.NULL);
                            sendReply(replyProxy, out);
                        }
                        case "requestPermission" -> {
                            if (PulseNotifier.isEnabledInOs(this)) {
                                sendReply(replyProxy, jsonObj("id", id, "status", "granted"));
                            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                pendingPermissionReply = replyProxy;
                                pendingPermissionId = id;
                                ServerStore.markPushPermissionAsked(this);
                                ActivityCompat.requestPermissions(this, new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQ_POST_NOTIFICATIONS);
                            } else {
                                sendReply(replyProxy, jsonObj("id", id, "status", "denied"));
                            }
                        }
                        case "register" -> {
                            String token = req.optString("token", "");
                            if (token.isEmpty()) {
                                sendReply(replyProxy, jsonObj("id", id, "ok", false));
                                return;
                            }
                            ServerStore.savePushToken(this, token);
                            // Reply once the token is saved: a scheduling hiccup must not leave the page waiting.
                            sendReply(replyProxy, jsonObj("id", id, "ok", true));
                            try {
                                PulseNotifier.ensureChannel(this);
                                PulseNotifier.schedule(this);
                            } catch (Exception ex) {
                                android.util.Log.w("PulseNotifier", "Schedule failed: " + ex.getMessage());
                            }
                            PulseNotifier.pollNowAsync(this);
                        }
                        case "unregister" -> {
                            ServerStore.clearPushToken(this);
                            PulseNotifier.cancel(this);
                            sendReply(replyProxy, jsonObj("id", id, "ok", true));
                        }
                        case "poll" -> PulseNotifier.pollNowAsync(this, () -> sendReply(replyProxy, jsonObj("id", id, "ok", true)));
                        default -> sendReply(replyProxy, jsonObj("id", id, "ok", false));
                    }
                } catch (Exception ex) {
                    // Always answer, so the page never waits out its timeout on a native error.
                    try {
                        String id = new JSONObject(raw).optString("id", "");
                        if (!id.isEmpty()) sendReply(replyProxy, jsonObj("id", id, "ok", false));
                    } catch (Exception ignored) {}
                }
            }
        );
    }

    private void sendReply(JavaScriptReplyProxy replyProxy, JSONObject payload) {
        runOnUiThread(() -> {
            if (!isDestroyed()) replyProxy.postMessage(payload.toString());
        });
    }

    private static JSONObject jsonObj(Object... kv) {
        JSONObject obj = new JSONObject();
        try {
            for (int i = 0; i + 1 < kv.length; i += 2) {
                obj.put(String.valueOf(kv[i]), kv[i + 1]);
            }
        } catch (Exception ignored) {}
        return obj;
    }

    @Nullable
    private static String intentTargetUrl(@Nullable Intent intent, @Nullable String server) {
        String oauth = oauthReturnUrl(intent, server);
        if (oauth != null) return oauth;
        if (intent == null || server == null) return null;
        String pushPath = intent.getStringExtra(PulseNotifier.EXTRA_PUSH_PATH);
        if (pushPath == null || pushPath.isEmpty()) return null;
        return ServerStore.resolvePushTarget(server, pushPath);
    }

    /** Maps pulse://oauth?result=<code> back to <server>/settings?oauth=<code> inside the WebView. */
    @Nullable
    private static String oauthReturnUrl(@Nullable Intent intent, @Nullable String server) {
        if (intent == null || server == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return null;
        Uri data = intent.getData();
        if (data == null || !"pulse".equals(data.getScheme()) || !"oauth".equals(data.getHost())) return null;
        String result = data.getQueryParameter("result");
        if (result == null || !result.matches("[A-Za-z0-9_-]{1,64}")) return null;
        return server + "/settings?oauth=" + Uri.encode(result);
    }
}
