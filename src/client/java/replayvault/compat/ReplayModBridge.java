package replayvault.compat;

import com.replaymod.core.ReplayMod;
import com.replaymod.core.SettingsRegistry;
import com.replaymod.editor.gui.MarkerProcessor;
import com.replaymod.recording.ReplayModRecording;
import com.replaymod.recording.Setting;
import com.replaymod.recording.handler.ConnectionEventHandler;
import com.replaymod.recording.packet.PacketListener;
import net.minecraft.client.Minecraft;

import java.nio.file.Path;

/**
 * All direct references to Replay Mod classes live here and nowhere else. Every member used is
 * public in ReplayMod 2.6.27 (verified against the 1.21.11 source): the singleton accessors, the
 * settings registry, PacketListener.addMarker/getCurrentDuration, and the MarkerProcessor cut/split
 * marker names — the exact mechanism the Replay Mod's own pause-menu Start/Stop buttons use.
 *
 * ReplayVault ships none of ReplayMod's (GPL) code; it only calls the installed jar at runtime.
 */
public final class ReplayModBridge implements RecorderBackend {

    public ReplayModBridge() {
        // Touch the singletons so construction fails fast (and the caller disables us)
        // if the installed Replay Mod version is incompatible.
        if (ReplayMod.instance == null || ReplayModRecording.instance == null) {
            throw new IllegalStateException("Replay Mod not initialized yet");
        }
    }

    private PacketListener packetListener() {
        ConnectionEventHandler handler = ReplayModRecording.instance.getConnectionEventHandler();
        return handler == null ? null : handler.getPacketListener();
    }

    @Override
    public boolean isCaptureActive() {
        return packetListener() != null;
    }

    @Override
    public long currentDuration() {
        PacketListener pl = packetListener();
        return pl == null ? 0L : pl.getCurrentDuration();
    }

    @Override
    public void markSegmentStart() {
        PacketListener pl = packetListener();
        if (pl != null) {
            // Assert the cut-at-zero rather than assuming auto-start was off: if the user (or a
            // per-server override) re-enabled auto-start, the capture began in the "writing" state
            // and the first clip would otherwise span from login — footage they never asked to
            // publish. A duplicate START_CUT at t=0 is harmless to MarkerProcessor.
            pl.addMarker(MarkerProcessor.MARKER_NAME_START_CUT, 0);
            pl.addMarker(MarkerProcessor.MARKER_NAME_END_CUT);
        }
    }

    @Override
    public long markSegmentStop() {
        PacketListener pl = packetListener();
        if (pl == null) return 0L;
        long t = pl.getCurrentDuration();
        pl.addMarker(MarkerProcessor.MARKER_NAME_START_CUT, (int) t);
        pl.addMarker(MarkerProcessor.MARKER_NAME_SPLIT, (int) t + 1);
        return t;
    }

    @Override
    public void applyManagedSettings() {
        SettingsRegistry registry = ReplayMod.instance.getSettingsRegistry();
        boolean dirty = false;
        if (!Boolean.TRUE.equals(registry.get(Setting.RECORD_SERVER))) {
            registry.set(Setting.RECORD_SERVER, true);
            dirty = true;
        }
        if (!Boolean.TRUE.equals(registry.get(Setting.RECORD_SINGLEPLAYER))) {
            registry.set(Setting.RECORD_SINGLEPLAYER, true);
            dirty = true;
        }
        if (!Boolean.TRUE.equals(registry.get(Setting.AUTO_POST_PROCESS))) {
            registry.set(Setting.AUTO_POST_PROCESS, true);
            dirty = true;
        }
        // With auto-start OFF, the Replay Mod drops a cut marker at t=0, so a session where the
        // record button is never pressed produces no replay file at all (it goes to raw/ locally).
        if (!Boolean.FALSE.equals(registry.get(Setting.AUTO_START_RECORDING))) {
            registry.set(Setting.AUTO_START_RECORDING, false);
            dirty = true;
        }
        if (dirty) {
            registry.save();
        }
    }

    @Override
    public Path replayFolder() {
        String configured = ReplayMod.instance.getSettingsRegistry()
                .get(com.replaymod.core.Setting.RECORDING_PATH);
        if (configured == null || configured.isBlank()) {
            configured = "./replay_recordings/";
        }
        return Minecraft.getInstance().gameDirectory.toPath().resolve(configured).normalize();
    }
}
