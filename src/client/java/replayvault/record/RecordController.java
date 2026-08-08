package replayvault.record;

import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.ChatFormatting;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.Component;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import replayvault.compat.RecorderBackend;
import replayvault.compat.ReplayModBridge;
import replayvault.config.RvConfig;
import replayvault.upload.UploadManager;
import replayvault.upload.UploadState;

import java.util.ArrayList;
import java.util.List;

/**
 * Tracks the capture session (one per server/world connection, mirroring the Replay Mod's packet
 * listener lifetime) and the clips the player explicitly records inside it. Clips are delimited
 * with the Replay Mod's own cut/split markers; the resulting .mcpr files appear after disconnect
 * and are picked up by {@link replayvault.upload.ReplayScanner}.
 */
public final class RecordController {
    private static final Logger LOG = LoggerFactory.getLogger("replayvault");

    private RecorderBackend backend;
    private boolean backendFailed;
    private boolean warnedMissingReplayMod;
    private boolean warnedNoFfmpeg;
    private boolean settingsApplied;

    private boolean captureWasActive;
    private long sessionStartWallMs;
    private final List<UploadState.Segment> segments = new ArrayList<>();

    private boolean recording;
    private long segmentStartDuration;
    private long lastKnownDuration;
    private long hintUntilMs;

    public void tick() {
        RecorderBackend b = backend();
        boolean active = false;
        try {
            active = b != null && b.isCaptureActive();
            if (active && recording) {
                lastKnownDuration = b.currentDuration();
            }
        } catch (Throwable t) {
            disableBackend(t);
            return;
        }

        if (active && !captureWasActive) {
            onSessionStart();
        } else if (!active && captureWasActive) {
            onSessionEnd();
        }
        captureWasActive = active;
    }

    private static final java.util.concurrent.atomic.AtomicBoolean ffmpegSetupStarted =
            new java.util.concurrent.atomic.AtomicBoolean();

    private void onSessionStart() {
        sessionStartWallMs = System.currentTimeMillis();
        segments.clear();
        recording = false;
        segmentStartDuration = 0;
        lastKnownDuration = 0;
        if (RvConfig.get().showHints) {
            hintUntilMs = System.currentTimeMillis() + 8000;
        }
        ensureFfmpeg();
    }

    /**
     * Clips should always carry video: if ffmpeg is missing, set it up automatically in the
     * background (probing spawns processes, so even the check runs off-thread).
     */
    private void ensureFfmpeg() {
        if (!RvConfig.get().captureVideo || !ffmpegSetupStarted.compareAndSet(false, true)) {
            return;
        }
        UploadManager.get().runInBackground(() -> {
            if (replayvault.video.Ffmpeg.locate() != null) return;
            chat(Component.literal("[ReplayVault] Setting up video recording (one-time ~90 MB ffmpeg download)…")
                    .withStyle(ChatFormatting.AQUA));
            try {
                replayvault.video.Ffmpeg.download(status ->
                        chat(Component.literal("[ReplayVault] " + status).withStyle(ChatFormatting.AQUA)));
            } catch (Exception e) {
                ffmpegSetupStarted.set(false); // allow a retry next session
                chat(Component.literal("[ReplayVault] Video setup failed (" + e.getMessage()
                        + "). Clips upload without video; run /rvault ffmpeg to retry.")
                        .withStyle(ChatFormatting.RED));
            }
        });
    }

    private void onSessionEnd() {
        long now = System.currentTimeMillis();
        if (recording) {
            // Disconnected mid-clip: the Replay Mod writes everything up to the disconnect,
            // so the clip runs from our start marker to the end of the capture.
            long estimate = Math.max(0, lastKnownDuration - segmentStartDuration);
            java.nio.file.Path video = replayvault.video.CaptureManager.stop(estimate, UploadManager.get()::runInBackground);
            segments.add(new UploadState.Segment(estimate, video == null ? null : video.toString()));
            recording = false;
        }
        if (!segments.isEmpty()) {
            UploadManager.get().expectSession(sessionStartWallMs, now, new ArrayList<>(segments));
            int n = segments.size();
            chat(Component.literal("[ReplayVault] " + n + (n == 1 ? " clip" : " clips")
                    + " saved by the Replay Mod — uploading now.").withStyle(ChatFormatting.AQUA));
            segments.clear();
        }
    }

    /** Bound to the record key; toggles clip recording. */
    public void toggle() {
        RecorderBackend b = backend();
        if (b == null) {
            if (!FabricLoader.getInstance().isModLoaded("replaymod")) {
                chat(Component.literal("[ReplayVault] The Replay Mod is not installed — get it from replaymod.com")
                        .withStyle(ChatFormatting.RED));
            } else {
                chat(Component.literal("[ReplayVault] Replay Mod integration failed — check the log.")
                        .withStyle(ChatFormatting.RED));
            }
            return;
        }
        try {
            if (!b.isCaptureActive()) {
                chat(Component.literal("[ReplayVault] The Replay Mod isn't capturing this session — join a world/server with recording enabled.")
                        .withStyle(ChatFormatting.RED));
                return;
            }
            if (!recording) {
                segmentStartDuration = b.currentDuration();
                lastKnownDuration = segmentStartDuration;
                b.markSegmentStart();
                recording = true;
                boolean video = replayvault.video.CaptureManager.start(System.currentTimeMillis());
                if (!video && RvConfig.get().captureVideo && !warnedNoFfmpeg) {
                    warnedNoFfmpeg = true;
                    chat(Component.literal("[ReplayVault] No video for this clip yet — video setup is still finishing in the background (the .mcpr still uploads).")
                            .withStyle(ChatFormatting.YELLOW));
                }
                chat(Component.literal("[ReplayVault] Recording" + (video ? " (with video)" : "")
                        + ". This clip will be uploaded to your PUBLIC profile when you leave the server. Press the record key again to stop.")
                        .withStyle(ChatFormatting.GOLD));
            } else {
                long elapsed = b.currentDuration() - segmentStartDuration;
                int minMs = RvConfig.get().minSegmentSeconds * 1000;
                if (elapsed < minMs) {
                    chat(Component.literal("[ReplayVault] Clip too short — keep recording at least "
                            + RvConfig.get().minSegmentSeconds + "s.").withStyle(ChatFormatting.YELLOW));
                    return;
                }
                long end = b.markSegmentStop();
                long duration = Math.max(0, end - segmentStartDuration);
                java.nio.file.Path video = replayvault.video.CaptureManager.stop(duration, UploadManager.get()::runInBackground);
                segments.add(new UploadState.Segment(duration, video == null ? null : video.toString()));
                recording = false;
                chat(Component.literal("[ReplayVault] Clip saved (" + format(duration)
                        + "). It uploads when you leave the server.").withStyle(ChatFormatting.GREEN));
            }
        } catch (Throwable t) {
            disableBackend(t);
        }
    }

    private RecorderBackend backend() {
        if (backend != null || backendFailed) return backend;
        if (!FabricLoader.getInstance().isModLoaded("replaymod")) {
            if (!warnedMissingReplayMod && Minecraft.getInstance().player != null) {
                warnedMissingReplayMod = true;
                chat(Component.literal("[ReplayVault] The Replay Mod is not installed, so nothing can be recorded. Get it from replaymod.com")
                        .withStyle(ChatFormatting.RED));
            }
            return null;
        }
        try {
            // Fully wire the bridge before publishing it, so a failure mid-setup leaves clean
            // state for the next-tick retry instead of a half-initialized backend.
            RecorderBackend b = new ReplayModBridge();
            if (RvConfig.get().manageReplayModSettings && !settingsApplied) {
                b.applyManagedSettings();
                settingsApplied = true;
            }
            UploadManager.get().setBackend(b);
            backend = b;
        } catch (Throwable t) {
            // Replay Mod present but not initialized yet, or an incompatible version.
            if (t instanceof IllegalStateException) {
                return null; // try again next tick
            }
            disableBackend(t);
        }
        return backend;
    }

    /** Re-apply managed settings when the config toggle changes. */
    public void onConfigSaved() {
        settingsApplied = false;
        if (backend != null && RvConfig.get().manageReplayModSettings) {
            try {
                backend.applyManagedSettings();
                settingsApplied = true;
            } catch (Throwable t) {
                disableBackend(t);
            }
        }
    }

    private void disableBackend(Throwable t) {
        LOG.error("[ReplayVault] Replay Mod integration failed — disabling. Installed Replay Mod version is likely incompatible.", t);
        backend = null;
        backendFailed = true;
        recording = false;
        chat(Component.literal("[ReplayVault] Replay Mod integration failed and was disabled — see the log.")
                .withStyle(ChatFormatting.RED));
    }

    // HUD accessors
    public boolean isRecording() {
        return recording;
    }

    public long recordingElapsedMs() {
        return Math.max(0, lastKnownDuration - segmentStartDuration);
    }

    public boolean showRecordHint() {
        return !recording && captureWasActive && System.currentTimeMillis() < hintUntilMs;
    }

    public static String format(long ms) {
        long s = ms / 1000;
        return String.format("%d:%02d", s / 60, s % 60);
    }

    private static void chat(Component msg) {
        Minecraft mc = Minecraft.getInstance();
        mc.execute(() -> {
            if (mc.player != null) {
                mc.player.displayClientMessage(msg, false);
            }
        });
    }
}
