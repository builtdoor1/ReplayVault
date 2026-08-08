package replayvault.compat;

import java.nio.file.Path;

/**
 * The seam between ReplayVault and the Replay Mod. The only implementation lives in
 * {@link ReplayModBridge}, which is only class-loaded when the Replay Mod is present.
 */
public interface RecorderBackend {
    /** True while the Replay Mod has a packet listener attached to the current connection. */
    boolean isCaptureActive();

    /** Milliseconds into the current capture (the replay's own timeline). */
    long currentDuration();

    /** Begin a clip: everything from now on is kept (mirrors the Replay Mod's own Start button). */
    void markSegmentStart();

    /**
     * End a clip: cut from now and split it into its own replay file (mirrors the Stop button).
     * The file itself only materializes when the player disconnects — that is inherent to the
     * Replay Mod's design (recordings are finalized in channelInactive).
     *
     * @return the capture timestamp (ms) at which the clip ended
     */
    long markSegmentStop();

    /** Flip the Replay Mod settings ReplayVault relies on. Safe to call repeatedly. */
    void applyManagedSettings();

    /** The folder finished .mcpr files land in (default .minecraft/replay_recordings). */
    Path replayFolder();
}
