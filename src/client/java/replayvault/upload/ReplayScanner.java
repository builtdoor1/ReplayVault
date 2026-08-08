package replayvault.upload;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import replayvault.compat.RecorderBackend;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.stream.Stream;

/**
 * Watches the Replay Mod's output folder for the .mcpr files produced from sessions where the
 * player pressed record. The Replay Mod exposes no API for "where did my recording end up"
 * (the path is private and the user may rename the file in the save dialog), so files are
 * matched by the metaData.json recording date landing inside the session window and the clip
 * duration matching an expected segment length.
 */
final class ReplayScanner {
    private static final Logger LOG = LoggerFactory.getLogger("replayvault");

    private static final long SESSION_WINDOW_SLACK_MS = 2 * 60 * 1000;
    // MarkerProcessor cuts exactly at the timestamps we marked (split adds +1 ms), so genuine
    // clips match within ~1 s. A tight tolerance keeps segments the user recorded with the
    // Replay Mod's own local-only GUI buttons from matching (and being uploaded) by accident.
    private static final long DURATION_TOLERANCE_MS = 2 * 1000;
    private static final long SESSION_EXPIRY_MS = 24 * 60 * 60 * 1000;

    /** Files already inspected this launch (path + size + mtime), to avoid rereading zips. */
    private final java.util.Set<String> inspected = new java.util.HashSet<>();

    /** Scans once; returns true if the state changed (new jobs enqueued or sessions expired). */
    boolean scan(RecorderBackend backend, UploadState state) {
        List<UploadState.PendingSession> sessions;
        synchronized (state) {
            if (state.pendingSessions.isEmpty()) return false;
            sessions = new ArrayList<>(state.pendingSessions);
        }

        boolean changed = expireOld(state);
        Path folder;
        try {
            folder = backend.replayFolder();
        } catch (Throwable t) {
            return changed;
        }
        if (folder == null || !Files.isDirectory(folder)) return changed;

        long oldestStart = sessions.stream().mapToLong(s -> s.startMs).min().orElse(Long.MAX_VALUE);
        List<Path> candidates = new ArrayList<>();
        try (Stream<Path> list = Files.list(folder)) {
            list.filter(p -> p.getFileName().toString().endsWith(".mcpr"))
                    .filter(p -> {
                        try {
                            return Files.getLastModifiedTime(p).toMillis() >= oldestStart - SESSION_WINDOW_SLACK_MS;
                        } catch (IOException e) {
                            return false;
                        }
                    })
                    .forEach(candidates::add);
        } catch (IOException e) {
            LOG.debug("[ReplayVault] cannot list replay folder", e);
            return changed;
        }

        for (Path file : candidates) {
            changed |= tryMatch(file, state);
        }
        if (changed) state.save();
        return changed;
    }

    private boolean tryMatch(Path file, UploadState state) {
        long size;
        long mtime;
        try {
            size = Files.size(file);
            mtime = Files.getLastModifiedTime(file).toMillis();
        } catch (IOException e) {
            return false;
        }
        String inspectKey = file + "|" + size + "|" + mtime;
        if (!inspected.add(inspectKey)) return false;

        McprMeta meta = McprMeta.read(file);
        if (meta == null || meta.durationMs() <= 0) return false;

        String key = UploadState.key(meta.date(), meta.durationMs(), size);
        synchronized (state) {
            if (state.seenKeys.contains(key)) return false;
            for (UploadState.UploadJob job : state.queue) {
                if (file.toString().equals(job.file) && job.sizeBytes == size) return false;
            }

            Iterator<UploadState.PendingSession> it = state.pendingSessions.iterator();
            while (it.hasNext()) {
                UploadState.PendingSession session = it.next();
                boolean inWindow = meta.date() >= session.startMs - SESSION_WINDOW_SLACK_MS
                        && meta.date() <= session.endMs + SESSION_WINDOW_SLACK_MS;
                if (!inWindow) continue;

                UploadState.Segment matched = null;
                long bestDelta = Long.MAX_VALUE;
                for (UploadState.Segment seg : session.segments) {
                    long delta = Math.abs(seg.durationMs - meta.durationMs());
                    if (delta <= DURATION_TOLERANCE_MS && delta < bestDelta) {
                        matched = seg;
                        bestDelta = delta;
                    }
                }
                if (matched == null) {
                    LOG.info("[ReplayVault] {} is inside the session window but matches no recorded clip length — leaving it local", file.getFileName());
                    continue;
                }

                session.segments.remove(matched);
                if (session.segments.isEmpty()) {
                    it.remove();
                }

                UploadState.UploadJob job = new UploadState.UploadJob();
                job.file = file.toString();
                job.enqueuedMs = System.currentTimeMillis();
                job.sizeBytes = size;
                job.durationMs = meta.durationMs();
                String name = file.getFileName().toString();
                job.title = name.endsWith(".mcpr") ? name.substring(0, name.length() - 5) : name;
                // The video was bound to this clip the moment the record key was released;
                // sidecar time-matching is only a fallback for pre-0.2.1 leftovers.
                job.videoFile = matched.videoFile != null ? matched.videoFile : findClipVideo(meta);
                if (job.videoFile != null) {
                    try {
                        Files.deleteIfExists(Path.of(job.videoFile + ".json"));
                    } catch (IOException ignored) {
                    }
                }
                state.queue.add(job);
                state.seenKeys.add(key);
                LOG.info("[ReplayVault] queued {} ({} ms) for upload", file.getFileName(), meta.durationMs());
                return true;
            }
        }
        return false;
    }

    /**
     * Pairs a finished .mcpr with the clip video recorded for the same segment. MarkerProcessor
     * adjusts each output's metaData date to the segment start, and the video sidecar records
     * the wall-clock the record key was pressed — the two agree within seconds.
     */
    private String findClipVideo(McprMeta meta) {
        try {
            Path videos = replayvault.config.RvConfig.dir().resolve("videos");
            if (!Files.isDirectory(videos)) return null;
            try (Stream<Path> list = Files.list(videos)) {
                for (Path sidecar : list.filter(p -> p.getFileName().toString().endsWith(".mp4.json")).toList()) {
                    try {
                        com.google.gson.JsonObject o = new com.google.gson.Gson().fromJson(
                                Files.readString(sidecar, java.nio.charset.StandardCharsets.UTF_8),
                                com.google.gson.JsonObject.class);
                        long start = o.get("clipStartWallMs").getAsLong();
                        long dur = o.get("durationMs").getAsLong();
                        boolean timeMatch = Math.abs(start - meta.date()) <= 8000;
                        boolean durMatch = Math.abs(dur - meta.durationMs()) <= 5000;
                        if (timeMatch && durMatch) {
                            Path mp4 = videos.resolve(sidecar.getFileName().toString().replace(".mp4.json", ".mp4"));
                            if (Files.isRegularFile(mp4)) {
                                Files.deleteIfExists(sidecar);
                                return mp4.toString();
                            }
                        }
                    } catch (Exception ignored) {
                    }
                }
            }
        } catch (Exception e) {
            LOG.debug("[ReplayVault] video pairing failed", e);
        }
        return null;
    }

    private boolean expireOld(UploadState state) {
        long cutoff = System.currentTimeMillis() - SESSION_EXPIRY_MS;
        synchronized (state) {
            return state.pendingSessions.removeIf(s -> s.endMs < cutoff);
        }
    }
}
