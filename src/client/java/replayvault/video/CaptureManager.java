package replayvault.video;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import replayvault.config.RvConfig;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.function.Consumer;

/**
 * Glue between the record button and the capture pipeline. All start/stop calls happen on the
 * client (render) thread; mp4 finalization is handed to a background consumer.
 */
public final class CaptureManager {
    private static final Logger LOG = LoggerFactory.getLogger("replayvault");
    private static final Gson GSON = new Gson();

    /** Reused frame arrays, shared across sessions to keep GC quiet (3.5 MB each). */
    private static final ConcurrentLinkedQueue<byte[]> POOL = new ConcurrentLinkedQueue<>();

    private static FrameCapture capture;
    private static VideoEncoder encoder;
    private static Path outputFile;
    private static long clipStartWallMs;
    private static FrameCapture retiring;

    private CaptureManager() {
    }

    public static boolean isCapturing() {
        return capture != null;
    }

    /** Starts capturing a clip. Returns false (with a log line) if video capture is unavailable. */
    public static boolean start(long startWallMs) {
        if (capture != null) return true;
        RvConfig cfg = RvConfig.get();
        if (!cfg.captureVideo) return false;
        String ffmpeg = Ffmpeg.locate();
        if (ffmpeg == null) return false;

        Minecraft mc = Minecraft.getInstance();
        int sourceW = mc.getMainRenderTarget().width;
        int sourceH = mc.getMainRenderTarget().height;
        int h = Math.min(cfg.videoHeight, sourceH);
        int w = Math.round((float) sourceW / sourceH * h);
        w -= w % 2;
        h -= h % 2;
        if (w <= 0 || h <= 0) return false;

        try {
            Path dir = RvConfig.dir().resolve("videos");
            clipStartWallMs = startWallMs;
            outputFile = dir.resolve(startWallMs + ".mp4");
            // Bytes arrive RGBA, rows bottom-up (GL origin) — ffmpeg vflips for free.
            encoder = new VideoEncoder(ffmpeg, w, h, cfg.videoFps, "rgba", true, outputFile, POOL::offer);
            capture = new FrameCapture(w, h, cfg.videoFps, encoder, POOL);
            LOG.info("[ReplayVault] capturing clip video {}x{}@{} -> {}", w, h, cfg.videoFps, outputFile.getFileName());
            return true;
        } catch (Exception e) {
            LOG.warn("[ReplayVault] could not start video capture", e);
            stopInternal(null);
            return false;
        }
    }

    /**
     * Stops capturing and returns the mp4 path this clip is bound to (null if no capture ran).
     * The mp4 finalization (ffmpeg flush) runs via {@code background}; on failure the file is
     * deleted, and downstream consumers skip missing files. A sidecar json (clip start +
     * duration) is also written for crash-recovery reconciliation.
     */
    public static Path stop(long durationMs, Consumer<Runnable> background) {
        FrameCapture activeCapture = capture;
        VideoEncoder activeEncoder = encoder;
        Path file = outputFile;
        long startMs = clipStartWallMs;
        capture = null;
        encoder = null;
        outputFile = null;
        if (activeCapture == null || activeEncoder == null) return null;

        // Let in-flight GPU readbacks drain on the render thread; resources free themselves.
        activeCapture.beginStop();
        retiring = activeCapture;

        background.accept(() -> {
            try {
                // Small grace so the last drained frames reach the encoder queue.
                Thread.sleep(300);
                Path mp4 = activeEncoder.finish();
                JsonObject sidecar = new JsonObject();
                sidecar.addProperty("clipStartWallMs", startMs);
                sidecar.addProperty("durationMs", durationMs);
                Files.writeString(file.resolveSibling(file.getFileName() + ".json"),
                        GSON.toJson(sidecar), StandardCharsets.UTF_8);
                LOG.info("[ReplayVault] clip video finalized: {} ({} bytes)", mp4.getFileName(), Files.size(mp4));
            } catch (Exception e) {
                LOG.warn("[ReplayVault] clip video finalization failed", e);
                try {
                    activeEncoder.close();
                    if (file != null) Files.deleteIfExists(file);
                } catch (Exception ignored) {
                }
            }
        });
        return file;
    }

    /** Called every frame by the runTick mixin. */
    public static void onFrame(Minecraft minecraft) {
        FrameCapture active = capture;
        if (active != null) {
            active.onFrame(minecraft);
        }
        FrameCapture retire = retiring;
        if (retire != null) {
            retire.onFrame(minecraft);
            if (retire.isFullyStopped()) retiring = null;
        }
    }

    private static void stopInternal(Consumer<Runnable> background) {
        if (capture != null) {
            capture.close();
            capture = null;
        }
        if (encoder != null) {
            encoder.close();
            encoder = null;
        }
        outputFile = null;
    }
}
