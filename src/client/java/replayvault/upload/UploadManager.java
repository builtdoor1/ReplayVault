package replayvault.upload;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import net.minecraft.ChatFormatting;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.HoverEvent;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import replayvault.compat.RecorderBackend;
import replayvault.config.RvConfig;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Owns the upload queue. Everything here runs on a single daemon worker thread — the Minecraft
 * client thread never blocks on network or disk. Failed uploads retry with exponential backoff
 * and survive restarts (the queue is persisted).
 */
public final class UploadManager {
    private static final Logger LOG = LoggerFactory.getLogger("replayvault");
    private static final Gson GSON = new Gson();
    private static final int MAX_AUTO_ATTEMPTS = 5;

    private static UploadManager instance;

    public static synchronized UploadManager get() {
        if (instance == null) {
            instance = new UploadManager();
        }
        return instance;
    }

    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "replayvault-worker");
        t.setDaemon(true);
        return t;
    });
    private final ReplayScanner scanner = new ReplayScanner();
    private HttpClient http;
    private AuthClient auth;

    private volatile RecorderBackend backend;

    // HUD snapshot fields
    private volatile String currentFileName;
    private final AtomicLong bytesSent = new AtomicLong();
    private volatile long totalBytes;
    private volatile boolean pausedNoEndpoint;
    private volatile String lastResult;
    private volatile long lastResultUntilMs;

    private UploadManager() {
    }

    public void init() {
        UploadState state = UploadState.get();
        synchronized (state) {
            // A crash mid-upload leaves UPLOADING behind; those must run again.
            for (UploadState.UploadJob job : state.queue) {
                if ("UPLOADING".equals(job.state)) {
                    job.state = "PENDING";
                }
            }
        }
        worker.execute(() -> reconcileOrphanVideos(state));
        worker.scheduleWithFixedDelay(this::pumpSafe, 3, 3, TimeUnit.SECONDS);
    }

    /**
     * Attaches leftover clip videos (mp4 + sidecar still on disk) to already-uploaded replays
     * whose video never made it — e.g. clips recorded before the 0.2.1 pairing fix. Matching is
     * by clip length against the job the scanner already validated.
     */
    private void reconcileOrphanVideos(UploadState state) {
        try {
            Path videos = RvConfig.dir().resolve("videos");
            if (!Files.isDirectory(videos)) return;
            List<Path> sidecars;
            try (var list = Files.list(videos)) {
                sidecars = list.filter(p -> p.getFileName().toString().endsWith(".mp4.json")).toList();
            }
            if (sidecars.isEmpty()) return;
            int attached = 0;
            for (Path sidecar : sidecars) {
                long dur;
                try {
                    JsonObject o = GSON.fromJson(Files.readString(sidecar, java.nio.charset.StandardCharsets.UTF_8), JsonObject.class);
                    dur = o.get("durationMs").getAsLong();
                } catch (Exception e) {
                    continue;
                }
                Path mp4 = videos.resolve(sidecar.getFileName().toString().replace(".mp4.json", ".mp4"));
                if (!Files.isRegularFile(mp4)) continue;
                UploadState.UploadJob best = null;
                long bestDelta = 5000;
                synchronized (state) {
                    for (UploadState.UploadJob job : state.queue) {
                        if (!"DONE".equals(job.state) || job.replayId == null || job.videoFile != null) continue;
                        long delta = Math.abs(job.durationMs - dur);
                        if (delta <= bestDelta) {
                            bestDelta = delta;
                            best = job;
                        }
                    }
                    if (best != null) {
                        best.videoFile = mp4.toString();
                        best.state = "VIDEO_PENDING";
                        best.attempts = 0;
                        best.nextAttemptMs = 0;
                        attached++;
                    }
                }
                if (best != null) Files.deleteIfExists(sidecar);
            }
            if (attached > 0) {
                state.save();
                LOG.info("[ReplayVault] attaching {} previously unpaired clip video(s)", attached);
            }
        } catch (Exception e) {
            LOG.debug("[ReplayVault] orphan video reconciliation failed", e);
        }
    }

    public void setBackend(RecorderBackend backend) {
        this.backend = backend;
    }

    /** Runs work on the upload worker thread (used for video finalization). */
    public void runInBackground(Runnable r) {
        worker.execute(r);
    }

    /**
     * Called by the RecordController when a session with recorded clips ends. Runs on the client
     * thread, so the disk write is handed to the worker.
     */
    public void expectSession(long startMs, long endMs, List<UploadState.Segment> segments) {
        UploadState state = UploadState.get();
        synchronized (state) {
            UploadState.PendingSession session = new UploadState.PendingSession();
            session.startMs = startMs;
            session.endMs = endMs;
            session.segments = segments;
            state.pendingSessions.add(session);
        }
        worker.execute(state::save);
    }

    /** Requeue everything that failed permanently. Runs on the client thread (keybind). */
    public void retryFailed() {
        UploadState state = UploadState.get();
        int n = 0;
        synchronized (state) {
            for (UploadState.UploadJob job : state.queue) {
                if ("FAILED".equals(job.state)) {
                    job.state = "PENDING";
                    job.attempts = 0;
                    job.nextAttemptMs = 0;
                    n++;
                }
            }
        }
        if (n > 0) worker.execute(state::save);
        String note = !RvConfig.get().autoUpload && n > 0 ? " (auto-upload is disabled — enable it in the config to process the queue)" : "";
        chat(Component.literal("[ReplayVault] " + (n == 0 ? "Nothing to retry." : "Retrying " + n + " upload(s)." + note))
                .withStyle(n == 0 ? ChatFormatting.YELLOW : ChatFormatting.AQUA));
    }

    private void pumpSafe() {
        try {
            pump();
        } catch (Throwable t) {
            LOG.error("[ReplayVault] upload worker error", t);
            currentFileName = null;
        }
    }

    private void pump() {
        RecorderBackend b = backend;
        UploadState state = UploadState.get();
        if (b != null) {
            scanner.scan(b, state);
        }

        RvConfig cfg = RvConfig.get();
        if (!cfg.autoUpload) {
            pausedNoEndpoint = false;
            return;
        }
        boolean hasWork;
        synchronized (state) {
            hasWork = state.queue.stream()
                    .anyMatch(j -> "PENDING".equals(j.state) || "VIDEO_PENDING".equals(j.state));
        }
        if (cfg.apiBaseUrl.isEmpty()) {
            pausedNoEndpoint = hasWork;
            return;
        }
        pausedNoEndpoint = false;
        if (!hasWork) return;

        long now = System.currentTimeMillis();
        UploadState.UploadJob job = null;
        boolean video = false;
        synchronized (state) {
            for (UploadState.UploadJob j : state.queue) {
                if ("PENDING".equals(j.state) && now >= j.nextAttemptMs) {
                    j.state = "UPLOADING";
                    job = j;
                    break;
                }
                if ("VIDEO_PENDING".equals(j.state) && now >= j.nextAttemptMs) {
                    job = j;
                    video = true;
                    break;
                }
            }
        }
        if (job == null) return;
        if (video) {
            processVideo(job, state, cfg);
        } else {
            process(job, state, cfg);
        }
    }

    private void process(UploadState.UploadJob job, UploadState state, RvConfig cfg) {
        Path file = Path.of(job.file);
        if (!Files.isRegularFile(file)) {
            finish(job, state, "FAILED", "file no longer exists", null);
            return;
        }
        String name = file.getFileName().toString();
        boolean retried401 = false;
        while (true) {
            try {
                String token = authClient().getToken(cfg.apiBaseUrl);

                currentFileName = name;
                bytesSent.set(0);
                totalBytes = Files.size(file);

                HttpRequest.Builder requestBuilder = HttpRequest.newBuilder(URI.create(cfg.apiBaseUrl + "/api/v1/replays"))
                        .timeout(Duration.ofMinutes(30))
                        .header("Authorization", "Bearer " + token)
                        .header("Content-Type", "application/octet-stream")
                        .PUT(ProgressBodyPublisher.of(file, bytesSent::addAndGet));
                if (job.title != null && !job.title.isBlank()) {
                    String headerSafe = job.title.replaceAll("[^\\x20-\\x7E]", "").trim();
                    if (!headerSafe.isEmpty()) {
                        requestBuilder.header("X-Replay-Title", headerSafe);
                    }
                }
                HttpRequest request = requestBuilder.build();
                HttpResponse<String> response = httpClient().send(request, HttpResponse.BodyHandlers.ofString());
                int code = response.statusCode();

                if (code == 201) {
                    String id = null;
                    try {
                        JsonObject o = GSON.fromJson(response.body(), JsonObject.class);
                        if (o != null && o.has("id")) id = o.get("id").getAsString();
                    } catch (Exception ignored) {
                    }
                    if (id != null && job.videoFile != null && Files.isRegularFile(Path.of(job.videoFile))) {
                        synchronized (state) {
                            job.state = "VIDEO_PENDING";
                            job.replayId = id;
                            job.attempts = 0;
                            job.nextAttemptMs = 0;
                        }
                        state.save();
                        setResult("replay uploaded — sending video");
                    } else {
                        finish(job, state, "DONE", null, id);
                    }
                } else if (code == 409) {
                    finish(job, state, "DUPLICATE", null, null);
                } else if (code == 401 && !retried401) {
                    authClient().invalidate();
                    retried401 = true;
                    continue;
                } else if (code == 400 || code == 413) {
                    finish(job, state, "FAILED", "rejected by server (" + code + "): " + truncate(response.body()), null);
                } else if (code == 429) {
                    // Rate limited: requeue without consuming the attempt budget, waiting long
                    // enough for even the daily (UTC-midnight) limit to eventually clear.
                    synchronized (state) {
                        job.state = "PENDING";
                        job.lastError = "rate limited (429)";
                        job.nextAttemptMs = System.currentTimeMillis() + 60 * 60 * 1000L;
                    }
                    state.save();
                    setResult("rate limited — retrying later");
                } else {
                    retryLater(job, state, "HTTP " + code);
                }
            } catch (Exception e) {
                // Includes RuntimeExceptions (malformed apiBaseUrl -> IllegalArgumentException,
                // non-JSON responses -> JsonSyntaxException): everything must route through the
                // bounded retry path, or the job would be stranded in UPLOADING forever.
                retryLater(job, state, e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            } finally {
                currentFileName = null;
            }
            return;
        }
    }

    /** Uploads the clip's screen-capture mp4 (+ a thumbnail from its first frame). */
    private void processVideo(UploadState.UploadJob job, UploadState state, RvConfig cfg) {
        Path video = Path.of(job.videoFile);
        String name = video.getFileName().toString();
        if (!Files.isRegularFile(video)) {
            finish(job, state, "DONE", null, job.replayId);
            return;
        }
        try {
            String token = authClient().getToken(cfg.apiBaseUrl);
            currentFileName = name;
            bytesSent.set(0);
            totalBytes = Files.size(video);
            HttpRequest request = HttpRequest.newBuilder(URI.create(cfg.apiBaseUrl + "/api/v1/replays/" + job.replayId + "/video"))
                    .timeout(Duration.ofMinutes(30))
                    .header("Authorization", "Bearer " + token)
                    .header("Content-Type", "video/mp4")
                    .PUT(ProgressBodyPublisher.of(video, bytesSent::addAndGet))
                    .build();
            HttpResponse<String> response = httpClient().send(request, HttpResponse.BodyHandlers.ofString());
            int code = response.statusCode();
            if (code == 204) {
                uploadThumbnail(job, video, token, cfg);
                if (!RvConfig.get().keepLocalVideos) {
                    try {
                        Files.deleteIfExists(video);
                        Files.deleteIfExists(Path.of(job.videoFile + ".json"));
                    } catch (IOException ignored) {
                    }
                }
                finish(job, state, "DONE", null, job.replayId);
            } else if (code == 401) {
                authClient().invalidate();
                retryVideoLater(job, state, "auth expired");
            } else if (code == 400 || code == 403 || code == 404 || code == 413) {
                // Permanent for the video only — the replay itself is already public.
                chat(Component.literal("[ReplayVault] Video for " + name + " was rejected (" + code + ") — the replay is up without it.")
                        .withStyle(ChatFormatting.YELLOW));
                finish(job, state, "DONE", null, job.replayId);
            } else {
                retryVideoLater(job, state, "HTTP " + code);
            }
        } catch (Exception e) {
            retryVideoLater(job, state, e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
        } finally {
            currentFileName = null;
        }
    }

    private void retryVideoLater(UploadState.UploadJob job, UploadState state, String error) {
        boolean permanent;
        synchronized (state) {
            job.attempts++;
            job.lastError = error;
            permanent = job.attempts >= MAX_AUTO_ATTEMPTS;
            if (!permanent) {
                job.state = "VIDEO_PENDING";
                long backoff = Math.min(30_000L << (job.attempts - 1), 10 * 60 * 1000L);
                job.nextAttemptMs = System.currentTimeMillis() + backoff;
            }
        }
        if (permanent) {
            chat(Component.literal("[ReplayVault] Video upload gave up after " + MAX_AUTO_ATTEMPTS
                    + " tries (" + error + ") — the replay is public without it.").withStyle(ChatFormatting.YELLOW));
            finish(job, state, "DONE", null, job.replayId);
        } else {
            state.save();
            setResult("video upload failed — retrying");
        }
    }

    private void uploadThumbnail(UploadState.UploadJob job, Path video, String token, RvConfig cfg) {
        try {
            String ffmpeg = replayvault.video.Ffmpeg.locate();
            if (ffmpeg == null) return;
            Path jpg = video.resolveSibling(video.getFileName() + ".thumb.jpg");
            if (!replayvault.video.Ffmpeg.extractThumbnail(ffmpeg, video, jpg)) return;
            if (Files.size(jpg) > 500_000) {
                Files.deleteIfExists(jpg);
                return;
            }
            HttpRequest request = HttpRequest.newBuilder(URI.create(cfg.apiBaseUrl + "/api/v1/replays/" + job.replayId + "/thumbnail"))
                    .timeout(Duration.ofSeconds(30))
                    .header("Authorization", "Bearer " + token)
                    .header("Content-Type", "image/jpeg")
                    .PUT(HttpRequest.BodyPublishers.ofFile(jpg))
                    .build();
            httpClient().send(request, HttpResponse.BodyHandlers.discarding());
            Files.deleteIfExists(jpg);
        } catch (Exception e) {
            LOG.debug("[ReplayVault] thumbnail upload skipped", e);
        }
    }

    private void finish(UploadState.UploadJob job, UploadState state, String result, String error, String replayId) {
        synchronized (state) {
            job.state = result;
            job.lastError = error;
            job.replayId = replayId;
        }
        state.save();
        String name = Path.of(job.file).getFileName().toString();
        switch (result) {
            case "DONE" -> {
                setResult("uploaded ✔");
                String link = link(replayId);
                Component msg;
                if (link != null) {
                    msg = Component.literal("[ReplayVault] Uploaded " + name + " ✔ ").withStyle(ChatFormatting.GREEN)
                            .append(Component.literal("[copy link]").withStyle(style -> style
                                    .withColor(ChatFormatting.AQUA)
                                    .withUnderlined(true)
                                    .withClickEvent(new ClickEvent.CopyToClipboard(link))
                                    .withHoverEvent(new HoverEvent.ShowText(Component.literal(link)))));
                } else {
                    msg = Component.literal("[ReplayVault] Uploaded " + name + " ✔").withStyle(ChatFormatting.GREEN);
                }
                chat(msg);
            }
            case "DUPLICATE" -> {
                setResult("already uploaded");
                chat(Component.literal("[ReplayVault] " + name + " was already on your profile.").withStyle(ChatFormatting.YELLOW));
            }
            default -> {
                setResult("upload failed ✖");
                chat(Component.literal("[ReplayVault] Upload of " + name + " failed permanently: " + error)
                        .withStyle(ChatFormatting.RED));
            }
        }
    }

    private void retryLater(UploadState.UploadJob job, UploadState state, String error) {
        boolean permanent;
        synchronized (state) {
            job.attempts++;
            job.lastError = error;
            permanent = job.attempts >= MAX_AUTO_ATTEMPTS;
            if (permanent) {
                job.state = "FAILED";
            } else {
                job.state = "PENDING";
                long backoff = Math.min(30_000L << (job.attempts - 1), 10 * 60 * 1000L);
                job.nextAttemptMs = System.currentTimeMillis() + backoff;
            }
        }
        state.save();
        String name = Path.of(job.file).getFileName().toString();
        if (permanent) {
            setResult("upload failed ✖");
            chat(Component.literal("[ReplayVault] Upload of " + name + " failed after " + MAX_AUTO_ATTEMPTS
                    + " tries (" + error + "). Retry from the ReplayVault config or the retry key.")
                    .withStyle(ChatFormatting.RED));
        } else {
            setResult("upload failed — retrying");
            LOG.warn("[ReplayVault] upload of {} failed ({}), attempt {}/{}", name, error, job.attempts, MAX_AUTO_ATTEMPTS);
        }
    }

    private String link(String replayId) {
        RvConfig cfg = RvConfig.get();
        if (replayId == null) return cfg.siteBaseUrl.isEmpty() ? null : cfg.siteBaseUrl;
        if (!cfg.siteBaseUrl.isEmpty()) return cfg.siteBaseUrl + "/#/replay/" + replayId;
        return cfg.apiBaseUrl + "/api/v1/replays/" + replayId + "/download";
    }

    private HttpClient httpClient() {
        if (http == null) {
            http = HttpClient.newBuilder()
                    .connectTimeout(Duration.ofSeconds(10))
                    .followRedirects(HttpClient.Redirect.NORMAL)
                    .build();
        }
        return http;
    }

    private AuthClient authClient() {
        if (auth == null) {
            auth = new AuthClient(httpClient());
        }
        return auth;
    }

    private void setResult(String text) {
        lastResult = text;
        lastResultUntilMs = System.currentTimeMillis() + 6000;
    }

    private static void chat(Component msg) {
        Minecraft mc = Minecraft.getInstance();
        mc.execute(() -> {
            if (mc.player != null) {
                mc.player.displayClientMessage(msg, false);
            }
        });
    }

    private static String truncate(String s) {
        if (s == null) return "";
        s = s.replaceAll("\\s+", " ").trim();
        return s.length() > 160 ? s.substring(0, 160) : s;
    }

    // ---- HUD snapshot ----

    public record HudInfo(String uploadingFile, long sent, long total, int queued,
                          boolean pausedNoEndpoint, String lastResult) {
    }

    public HudInfo hudInfo() {
        UploadState state = UploadState.get();
        int queued;
        synchronized (state) {
            queued = (int) state.queue.stream()
                    .filter(j -> "PENDING".equals(j.state) || "VIDEO_PENDING".equals(j.state)).count();
        }
        String result = System.currentTimeMillis() < lastResultUntilMs ? lastResult : null;
        return new HudInfo(currentFileName, bytesSent.get(), totalBytes, queued, pausedNoEndpoint, result);
    }
}
