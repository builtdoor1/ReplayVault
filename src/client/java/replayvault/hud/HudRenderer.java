package replayvault.hud;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import replayvault.ReplayVaultClient;
import replayvault.config.RvConfig;
import replayvault.record.RecordController;
import replayvault.upload.UploadManager;

/**
 * Small status stack in the top-left: record state, upload progress with live speed,
 * and transient results. Colors always carry full alpha — 1.21.11's drawString silently
 * skips text whose color has alpha 0.
 */
public final class HudRenderer {
    private static final int WHITE = 0xFFFFFFFF;
    private static final int RED = 0xFFFF5555;
    private static final int AQUA = 0xFF55FFFF;
    private static final int YELLOW = 0xFFFFFF55;
    private static final int GREEN = 0xFF55FF55;
    private static final int GRAY = 0xFFAAAAAA;

    private static long lastSpeedSampleMs;
    private static long lastSpeedSampleBytes;
    private static double bytesPerSecond;

    public static void render(GuiGraphics graphics) {
        Minecraft mc = Minecraft.getInstance();
        if (mc.player == null || mc.options.hideGui || !RvConfig.get().hudEnabled) {
            return;
        }
        RecordController controller = ReplayVaultClient.controller();
        UploadManager.HudInfo upload = UploadManager.get().hudInfo();

        int x = 4;
        int y = 4;
        int lineHeight = mc.font.lineHeight + 2;

        if (controller.isRecording()) {
            boolean blink = (System.currentTimeMillis() / 500) % 2 == 0;
            String key = ReplayVaultClient.recordKeyName();
            graphics.drawString(mc.font, (blink ? "● " : "   ") + "REC " + RecordController.format(controller.recordingElapsedMs())
                    + "  [" + key + "] stop", x, y, RED);
            y += lineHeight;
        } else if (controller.showRecordHint()) {
            graphics.drawString(mc.font, "[" + ReplayVaultClient.recordKeyName() + "] record a clip", x, y, GRAY);
            y += lineHeight;
        }

        if (upload.uploadingFile() != null && upload.total() > 0) {
            long sent = Math.min(upload.sent(), upload.total());
            int percent = (int) (sent * 100 / upload.total());
            graphics.drawString(mc.font, "↑ " + percent + "%  " + speed(sent) + "  " + upload.uploadingFile(), x, y, AQUA);
            y += lineHeight;
        } else {
            resetSpeed();
            if (upload.queued() > 0) {
                graphics.drawString(mc.font, "↑ " + upload.queued() + " upload(s) queued", x, y, GRAY);
                y += lineHeight;
            }
        }

        if (upload.pausedNoEndpoint()) {
            graphics.drawString(mc.font, "uploads waiting — set the API URL in the ReplayVault config", x, y, YELLOW);
            y += lineHeight;
        }

        if (upload.lastResult() != null) {
            int color = upload.lastResult().contains("failed") ? RED
                    : upload.lastResult().contains("already") ? YELLOW : GREEN;
            graphics.drawString(mc.font, upload.lastResult(), x, y, color);
        }
    }

    private static String speed(long sentBytes) {
        long now = System.currentTimeMillis();
        if (lastSpeedSampleMs == 0 || sentBytes < lastSpeedSampleBytes) {
            lastSpeedSampleMs = now;
            lastSpeedSampleBytes = sentBytes;
            bytesPerSecond = 0;
        } else if (now - lastSpeedSampleMs >= 500) {
            double instant = (sentBytes - lastSpeedSampleBytes) * 1000.0 / (now - lastSpeedSampleMs);
            bytesPerSecond = bytesPerSecond == 0 ? instant : bytesPerSecond * 0.7 + instant * 0.3;
            lastSpeedSampleMs = now;
            lastSpeedSampleBytes = sentBytes;
        }
        if (bytesPerSecond <= 0) return "…";
        if (bytesPerSecond >= 1024 * 1024) return String.format("%.1f MB/s", bytesPerSecond / (1024 * 1024));
        return String.format("%.0f KB/s", bytesPerSecond / 1024);
    }

    private static void resetSpeed() {
        lastSpeedSampleMs = 0;
        lastSpeedSampleBytes = 0;
        bytesPerSecond = 0;
    }

    private HudRenderer() {
    }
}
