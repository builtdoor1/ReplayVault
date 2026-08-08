package replayvault.upload;

import com.google.gson.Gson;
import com.google.gson.JsonObject;

import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Minimal reader for the metaData.json inside a .mcpr (which is a plain zip).
 * Format documented by ReplayStudio's ReplayMetaData.
 */
public record McprMeta(long date, long durationMs, String serverName, String mcVersion) {

    private static final Gson GSON = new Gson();

    /** Returns null if the file is not a readable replay. */
    public static McprMeta read(Path mcpr) {
        try (ZipFile zip = new ZipFile(mcpr.toFile())) {
            ZipEntry entry = zip.getEntry("metaData.json");
            if (entry == null || zip.getEntry("recording.tmcpr") == null) {
                return null;
            }
            try (InputStreamReader reader = new InputStreamReader(zip.getInputStream(entry), StandardCharsets.UTF_8)) {
                JsonObject o = GSON.fromJson(reader, JsonObject.class);
                if (o == null) return null;
                long date = o.has("date") ? o.get("date").getAsLong() : 0;
                long duration = o.has("duration") ? o.get("duration").getAsLong() : 0;
                String server = o.has("serverName") ? o.get("serverName").getAsString() : null;
                String mc = o.has("mcversion") ? o.get("mcversion").getAsString() : null;
                return new McprMeta(date, duration, server, mc);
            }
        } catch (Exception e) {
            return null;
        }
    }
}
