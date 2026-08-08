package replayvault.upload;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.mojang.authlib.properties.Property;
import com.mojang.authlib.yggdrasil.ProfileResult;
import net.minecraft.client.Minecraft;
import net.minecraft.world.entity.player.ProfileKeyPair;
import net.minecraft.world.entity.player.ProfilePublicKey;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Signature;
import java.time.Duration;
import java.util.Base64;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

/**
 * Proves account ownership to the backend using the player's Mojang-issued profile
 * certificate: the backend hands out a nonce ("serverId"), the mod signs it with the
 * certificate's private key, and sends the Mojang-signed certificate plus the
 * Mojang-signed textures property (which carries the canonical username). The backend
 * verifies everything offline against Mojang's published signing keys — it never has
 * to call Mojang (whose APIs block Cloudflare Workers), and the mod never sends its
 * session token anywhere. Must only be called from the upload worker thread.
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
        if (uuid == null) {
            throw new IOException("No Minecraft session (offline account?)");
        }

        JsonObject handshakeBody = new JsonObject();
        handshakeBody.addProperty("uuid", uuid.toString());
        handshakeBody.addProperty("username", username);
        JsonObject handshake = postJson(apiBase + "/api/v1/auth/handshake", handshakeBody);
        String serverId = handshake.get("serverId").getAsString();

        JsonObject verifyBody = buildIdentityProof(mc, uuid, serverId);
        JsonObject verified = postJson(apiBase + "/api/v1/auth/verify", verifyBody);
        token = verified.get("token").getAsString();
        long ttl = verified.has("expiresInSeconds") ? verified.get("expiresInSeconds").getAsLong() : 3600;
        tokenExpiresAtMs = System.currentTimeMillis() + ttl * 1000;
        return token;
    }

    private static JsonObject buildIdentityProof(Minecraft mc, UUID uuid, String serverId) throws IOException, InterruptedException {
        ProfileKeyPair keyPair;
        try {
            keyPair = mc.getProfileKeyPairManager().prepareKeyPair()
                    .get(20, TimeUnit.SECONDS)
                    .orElseThrow(() -> new IOException("No Mojang player certificate available (offline account, or chat signing unavailable)"));
        } catch (java.util.concurrent.ExecutionException | java.util.concurrent.TimeoutException e) {
            throw new IOException("Could not obtain the Mojang player certificate: " + e.getMessage(), e);
        }
        ProfilePublicKey.Data cert = keyPair.publicKey().data();

        // The signed textures property carries the canonical profile name; fetching our
        // own profile happens from the player's machine, which Mojang allows.
        ProfileResult result = mc.services().sessionService().fetchProfile(uuid, true);
        if (result == null) {
            throw new IOException("Could not fetch your Mojang profile");
        }
        Property textures = result.profile().properties().get("textures").stream()
                .filter(p -> p.signature() != null)
                .findFirst()
                .orElseThrow(() -> new IOException("Mojang profile has no signed textures property"));

        byte[] nonceSignature;
        try {
            Signature signature = Signature.getInstance("SHA256withRSA");
            signature.initSign(keyPair.privateKey());
            signature.update(serverId.getBytes(StandardCharsets.US_ASCII));
            nonceSignature = signature.sign();
        } catch (GeneralSecurityException e) {
            throw new IOException("Could not sign the auth nonce: " + e.getMessage(), e);
        }

        Base64.Encoder b64 = Base64.getEncoder();
        JsonObject body = new JsonObject();
        body.addProperty("uuid", uuid.toString());
        body.addProperty("serverId", serverId);
        body.addProperty("certPublicKey", b64.encodeToString(cert.key().getEncoded()));
        body.addProperty("certExpiresAtMs", cert.expiresAt().toEpochMilli());
        body.addProperty("certSignature", b64.encodeToString(cert.keySignature()));
        body.addProperty("nonceSignature", b64.encodeToString(nonceSignature));
        body.addProperty("skinPropertyValue", textures.value());
        body.addProperty("skinPropertySignature", textures.signature());
        return body;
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
