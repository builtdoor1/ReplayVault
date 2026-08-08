package replayvault.config;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import net.fabricmc.loader.api.FabricLoader;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

public final class RvConfig {
    private static final Logger LOG = LoggerFactory.getLogger("replayvault");
    private static final Gson GSON = new GsonBuilder().setPrettyPrinting().create();
    private static RvConfig instance;

    /** Base URL of the ReplayVault backend, e.g. https://replayvault-api.example.workers.dev — empty disables uploads. */
    public String apiBaseUrl = "";
    /** Base URL of the public website, used for share links in chat. Optional. */
    public String siteBaseUrl = "";
    public boolean autoUpload = true;
    /**
     * When true, ReplayVault sets the Replay Mod settings it needs: record server/singleplayer ON,
     * auto post-process ON, auto-start recording OFF (so nothing is produced unless you press record).
     */
    public boolean manageReplayModSettings = true;
    public boolean hudEnabled = true;
    public boolean showHints = true;
    public int minSegmentSeconds = 2;
    /** Record an OBS-style screen capture of each clip and attach it to the upload. */
    public boolean captureVideo = true;
    public int videoFps = 30;
    public int videoHeight = 720;
    /** Keep the local mp4 after it uploaded (they add up — ~20-30 MB per minute). */
    public boolean keepLocalVideos = false;

    public static RvConfig get() {
        if (instance == null) {
            instance = load();
        }
        return instance;
    }

    public static Path dir() {
        return FabricLoader.getInstance().getConfigDir().resolve("replayvault");
    }

    private static Path file() {
        return dir().resolve("config.json");
    }

    private static RvConfig load() {
        try {
            if (Files.exists(file())) {
                RvConfig cfg = GSON.fromJson(Files.readString(file(), StandardCharsets.UTF_8), RvConfig.class);
                if (cfg != null) {
                    cfg.normalize();
                    return cfg;
                }
            }
        } catch (Exception e) {
            LOG.warn("[ReplayVault] config unreadable, using defaults", e);
        }
        RvConfig cfg = new RvConfig();
        cfg.save();
        return cfg;
    }

    public void save() {
        normalize();
        try {
            Files.createDirectories(dir());
            Files.writeString(file(), GSON.toJson(this), StandardCharsets.UTF_8);
        } catch (IOException e) {
            LOG.warn("[ReplayVault] could not save config", e);
        }
    }

    public void normalize() {
        apiBaseUrl = normalizeUrl(apiBaseUrl, "API base URL");
        siteBaseUrl = normalizeUrl(siteBaseUrl, "website URL");
        if (minSegmentSeconds < 1) minSegmentSeconds = 1;
        if (minSegmentSeconds > 60) minSegmentSeconds = 60;
        if (videoFps < 15) videoFps = 15;
        if (videoFps > 60) videoFps = 60;
        if (videoHeight < 360) videoHeight = 360;
        if (videoHeight > 1440) videoHeight = 1440;
    }

    private static String normalizeUrl(String s, String what) {
        if (s == null) return "";
        s = s.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        if (!s.isEmpty() && !s.startsWith("https://") && !s.startsWith("http://")) {
            LOG.warn("[ReplayVault] {} '{}' has no http(s):// scheme — ignoring it until fixed", what, s);
            return "";
        }
        return s;
    }
}
