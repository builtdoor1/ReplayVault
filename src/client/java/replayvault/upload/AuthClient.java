package replayvault.upload;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.UUID;

/**
 * Proves account ownership to the backend using the same session-server handshake Minecraft
 * servers use: the backend hands out a nonce ("serverId"), the client calls Mojang's joinServer
 * with it, and the backend confirms via hasJoined. The backend therefore never trusts the
 * client-supplied UUID/username. Must only be called from the upload worker thread (blocking IO).
 */
final class AuthClient {
    private static final Gson GSON = new Gson();

    private final HttpClient http;
    private String token;
    private long tokenExpiresAtMs;

    AuthClient(HttpClient http) {
        this.http = http;
    }

    synchronized void invalidate() {
        token = null;
    }

    /** Returns a valid bearer token, performing the handshake if needed. Throws on failure. */
    synchronized String getToken(String apiBase) throws IOException, InterruptedException {
        if (token != null && System.currentTimeMillis() < tokenExpiresAtMs - 5 * 60 * 1000) {
            return token;
        }

        Minecraft mc = Minecraft.getInstance();
        UUID uuid = mc.getUser().getProfileId();
        String username = mc.getUser().getName();
        String accessToken = mc.getUser().getAccessToken();
        if (uuid == null || accessToken == null || accessToken.isBlank()) {
            throw new IOException("No Minecraft session (offline account?)");
        }

        JsonObject handshakeBody = new JsonObject();
        handshakeBody.addProperty("uuid", uuid.toString());
        handshakeBody.addProperty("username", username);
        JsonObject handshake = postJson(apiBase + "/api/v1/auth/handshake", handshakeBody);
        String serverId = handshake.get("serverId").getAsString();

        try {
            mc.services().sessionService().joinServer(uuid, accessToken, serverId);
        } catch (Exception e) {
            throw new IOException("Mojang session verification failed: " + e.getMessage(), e);
        }

        JsonObject verifyBody = new JsonObject();
        verifyBody.addProperty("uuid", uuid.toString());
        verifyBody.addProperty("serverId", serverId);
        JsonObject verified = postJson(apiBase + "/api/v1/auth/verify", verifyBody);
        token = verified.get("token").getAsString();
        long ttl = verified.has("expiresInSeconds") ? verified.get("expiresInSeconds").getAsLong() : 3600;
        tokenExpiresAtMs = System.currentTimeMillis() + ttl * 1000;
        return token;
    }

    private JsonObject postJson(String url, JsonObject body) throws IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofSeconds(15))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(GSON.toJson(body), StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() / 100 != 2) {
            throw new IOException("HTTP " + response.statusCode() + " from " + url + ": " + truncate(response.body()));
        }
        JsonObject parsed = GSON.fromJson(response.body(), JsonObject.class);
        if (parsed == null) throw new IOException("Empty response from " + url);
        return parsed;
    }

    private static String truncate(String s) {
        if (s == null) return "";
        return s.length() > 200 ? s.substring(0, 200) : s;
    }
}
