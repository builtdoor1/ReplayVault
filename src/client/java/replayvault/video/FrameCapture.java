package replayvault.video;

import com.mojang.blaze3d.buffers.GpuBuffer;
import com.mojang.blaze3d.systems.CommandEncoder;
import com.mojang.blaze3d.systems.GpuDevice;
import com.mojang.blaze3d.systems.RenderPass;
import com.mojang.blaze3d.systems.RenderSystem;
import com.mojang.blaze3d.textures.FilterMode;
import com.mojang.blaze3d.textures.GpuTexture;
import com.mojang.blaze3d.textures.GpuTextureView;
import com.mojang.blaze3d.textures.TextureFormat;
import net.minecraft.client.Minecraft;
import net.minecraft.client.renderer.RenderPipelines;

import java.util.OptionalInt;
import java.util.concurrent.ConcurrentLinkedQueue;

/**
 * Continuous framebuffer capture on the render thread, following vanilla's own
 * TracyFrameCapture pattern (verified against decompiled 1.21.11 — see
 * docs/capture-1.21.11.md): a fullscreen-triangle downscale blit into a small RGBA8
 * texture, then an async copyTextureToBuffer into a ring of persistently-mapped PBOs.
 * The fence callback (fired in RenderSystem.executePendingTasks at the top of a later
 * runTick) is the ONLY thing that authorizes mapping a slot. Nothing here stalls the
 * GPU; the render-thread cost is one ~3 MiB memcpy per captured frame.
 */
public final class FrameCapture implements AutoCloseable {
    private static final int SLOTS = 3;

    private static final int FREE = 0;
    private static final int IN_FLIGHT = 1;
    private static final int READY = 2;

    private final int width;
    private final int height;
    private final int frameBytes;
    private final long frameIntervalNanos;
    private final VideoEncoder encoder;
    private final ConcurrentLinkedQueue<byte[]> pool;

    private GpuTexture texture;
    private GpuTextureView textureView;
    private final GpuBuffer[] buffers = new GpuBuffer[SLOTS];
    private final int[] state = new int[SLOTS];
    private long nextCaptureNanos;
    private boolean stopping;
    private boolean closed;

    FrameCapture(int width, int height, int fps, VideoEncoder encoder, ConcurrentLinkedQueue<byte[]> pool) {
        this.width = width;
        this.height = height;
        this.frameBytes = width * height * 4;
        this.frameIntervalNanos = 1_000_000_000L / fps;
        this.encoder = encoder;
        this.pool = pool;

        GpuDevice dev = RenderSystem.getDevice();
        texture = dev.createTexture(() -> "ReplayVault capture",
                GpuTexture.USAGE_COPY_SRC | GpuTexture.USAGE_RENDER_ATTACHMENT,
                TextureFormat.RGBA8, width, height, 1, 1);
        textureView = dev.createTextureView(texture);
        for (int i = 0; i < SLOTS; i++) {
            buffers[i] = dev.createBuffer(() -> "ReplayVault capture pbo",
                    GpuBuffer.USAGE_COPY_DST | GpuBuffer.USAGE_MAP_READ, frameBytes);
            state[i] = FREE;
        }
        nextCaptureNanos = System.nanoTime();
    }

    /** Called every frame from the runTick mixin (render thread, outside any RenderPass). */
    void onFrame(Minecraft minecraft) {
        if (closed) return;
        CommandEncoder encoderGpu = RenderSystem.getDevice().createCommandEncoder();

        // 1. Drain slots whose fences completed (callback flipped them READY).
        for (int i = 0; i < SLOTS; i++) {
            if (state[i] == READY) {
                byte[] frame = pool.poll();
                if (frame == null || frame.length != frameBytes) frame = new byte[frameBytes];
                try (GpuBuffer.MappedView view = encoderGpu.mapBuffer(buffers[i], true, false)) {
                    view.data().get(0, frame, 0, frameBytes);
                    encoder.submitFrame(frame);
                } catch (Exception e) {
                    pool.offer(frame);
                }
                state[i] = FREE;
            }
        }

        if (stopping) {
            if (allFree()) closeResources();
            return;
        }

        // 2. Frame pacing.
        long now = System.nanoTime();
        if (now < nextCaptureNanos) return;
        nextCaptureNanos = Math.max(nextCaptureNanos + frameIntervalNanos, now - frameIntervalNanos);

        int slot = -1;
        for (int i = 0; i < SLOTS; i++) {
            if (state[i] == FREE) {
                slot = i;
                break;
            }
        }
        if (slot < 0) return; // GPU is behind — skip rather than stall

        // 3. GPU downscale blit (vanilla TRACY_BLIT recipe).
        try (RenderPass pass = encoderGpu.createRenderPass(() -> "ReplayVault capture blit",
                textureView, OptionalInt.empty())) {
            pass.setPipeline(RenderPipelines.TRACY_BLIT);
            pass.bindTexture("InSampler",
                    minecraft.getMainRenderTarget().getColorTextureView(),
                    RenderSystem.getSamplerCache().getClampToEdge(FilterMode.LINEAR));
            pass.draw(0, 3);
        }

        // 4. Async readback; the fence callback authorizes the map later.
        final int s = slot;
        state[s] = IN_FLIGHT;
        encoderGpu.copyTextureToBuffer(texture, buffers[s], 0L, () -> state[s] = READY, 0);
    }

    /** Begin shutdown: keep draining in-flight readbacks; resources close once drained. */
    void beginStop() {
        stopping = true;
        if (allFree()) closeResources();
    }

    boolean isFullyStopped() {
        return closed;
    }

    private boolean allFree() {
        for (int s : state) if (s != FREE) return false;
        return true;
    }

    private void closeResources() {
        if (closed) return;
        closed = true;
        for (GpuBuffer b : buffers) {
            try {
                b.close();
            } catch (Exception ignored) {
            }
        }
        try {
            textureView.close();
        } catch (Exception ignored) {
        }
        try {
            texture.close();
        } catch (Exception ignored) {
        }
    }

    @Override
    public void close() {
        closeResources();
    }
}
