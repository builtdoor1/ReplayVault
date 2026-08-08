package replayvault.upload;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import replayvault.config.RvConfig;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Everything ReplayVault must remember across restarts, in one Gson file:
 * sessions whose .mcpr files haven't appeared yet, the upload queue, and a
 * ledger of already-handled files so nothing uploads twice.
 */
public final class UploadState {
    private static final Logger LOG = LoggerFactory.getLogger("replayvault");
    private static final Gson GSON = new GsonBuilder().setPrettyPrinting().create();

    /** One explicitly recorded clip: its length plus the screen-capture bound at stop time. */
    public static final class Segment {
        public long durationMs;
        public String videoFile;

        public Segment() {
        }

        public Segment(long durationMs, String videoFile) {
            this.durationMs = durationMs;
            this.videoFile = videoFile;
        }
    }

    public static final class PendingSession {
        public long startMs;
        public long endMs;
        public List<Segment> segments = new ArrayList<>();
        /** Legacy field (pre-0.2.1) — migrated into {@link #segments} on load. */
        public List<Long> segmentDurationsMs;
    }

    public static final class UploadJob {
        public String file;
        public long enqueuedMs;
        public long sizeBytes;
        public long durationMs;
        public int attempts;
        public String state = "PENDING"; // PENDING, UPLOADING, DONE, DUPLICATE, FAILED
        public String lastError;
        public String replayId;
        public long nextAttemptMs;
        public String title;
        /** Path of the clip's screen-capture mp4 (uploaded after the .mcpr gets its id). */
        public String videoFile;
    }

    public List<PendingSession> pendingSessions = new ArrayList<>();
    public List<UploadJob> queue = new ArrayList<>();
    /** Keys "date_duration_size" of replay files already matched/enqueued. */
    public Set<String> seenKeys = new HashSet<>();

    private static UploadState instance;

    public static synchronized UploadState get() {
        if (instance == null) {
            instance = load();
        }
        return instance;
    }

    private static Path file() {
        return RvConfig.dir().resolve("state.json");
    }

    private static UploadState load() {
        try {
            if (Files.exists(file())) {
                UploadState s = GSON.fromJson(Files.readString(file(), StandardCharsets.UTF_8), UploadState.class);
                if (s != null) {
                    if (s.pendingSessions == null) s.pendingSessions = new ArrayList<>();
                    if (s.queue == null) s.queue = new ArrayList<>();
                    if (s.seenKeys == null) s.seenKeys = new HashSet<>();
                    for (PendingSession ps : s.pendingSessions) {
                        if (ps.segments == null) ps.segments = new ArrayList<>();
                        if (ps.segmentDurationsMs != null) {
                            for (Long d : ps.segmentDurationsMs) ps.segments.add(new Segment(d, null));
                            ps.segmentDurationsMs = null;
                        }
                    }
                    return s;
                }
            }
        } catch (Exception e) {
            LOG.warn("[ReplayVault] state.json unreadable, starting fresh", e);
        }
        return new UploadState();
    }

    public void save() {
        // Serialize under the monitor, but write outside it: the render thread reads HUD counts
        // under this monitor every frame and must never wait on a disk write.
        String json;
        synchronized (this) {
            json = GSON.toJson(this);
        }
        try {
            Files.createDirectories(RvConfig.dir());
            Path tmp = file().resolveSibling("state.json.tmp");
            Files.writeString(tmp, json, StandardCharsets.UTF_8);
            Files.move(tmp, file(), StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException e) {
            LOG.warn("[ReplayVault] could not save state", e);
        }
    }

    public static String key(long date, long durationMs, long sizeBytes) {
        return date + "_" + durationMs + "_" + sizeBytes;
    }
}
