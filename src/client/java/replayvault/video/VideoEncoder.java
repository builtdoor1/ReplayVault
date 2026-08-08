package replayvault.video;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.BufferedOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Feeds raw frames to an ffmpeg subprocess. Frames are handed off on the render thread via a
 * bounded queue and written to ffmpeg's stdin by a dedicated daemon thread; when the queue is
 * full the frame is DROPPED (a skipped video frame is invisible, a stalled render thread is not).
 * Pure Java — headless-testable without Minecraft.
 */
public final class VideoEncoder implements AutoCloseable {
    private static final Logger LOG = LoggerFactory.getLogger("replayvault");

    private final Process process;
    private final OutputStream stdin;
    private final Thread writer;
    private final BlockingQueue<byte[]> queue;
    private final AtomicBoolean closed = new AtomicBoolean();
    private final AtomicInteger dropped = new AtomicInteger();
    private final Path output;
    private final java.util.function.Consumer<byte[]> recycler;

    public VideoEncoder(String ffmpeg, int width, int height, int fps,
                        String pixelFormat, boolean verticalFlip, Path output,
                        java.util.function.Consumer<byte[]> recycler) throws IOException {
        this.output = output;
        this.recycler = recycler;
        Files.createDirectories(output.getParent());
        ProcessBuilder pb = new ProcessBuilder(
                Ffmpeg.encodeCommand(ffmpeg, width, height, fps, pixelFormat, verticalFlip, output));
        pb.redirectErrorStream(true);
        this.process = pb.start();
        this.stdin = new BufferedOutputStream(process.getOutputStream(), 1 << 20);
        this.queue = new ArrayBlockingQueue<>(4);
        this.writer = new Thread(this::writeLoop, "replayvault-encoder");
        this.writer.setDaemon(true);
        this.writer.start();
        // Drain ffmpeg's merged output so the pipe never blocks; log at debug.
        Thread drainer = new Thread(() -> {
            try {
                process.getInputStream().transferTo(OutputStream.nullOutputStream());
            } catch (IOException ignored) {
            }
        }, "replayvault-encoder-log");
        drainer.setDaemon(true);
        drainer.start();
    }

    /** Called from the render thread: hands the frame off without blocking. */
    public void submitFrame(byte[] frame) {
        if (closed.get()) return;
        if (!queue.offer(frame)) {
            dropped.incrementAndGet();
        }
    }

    private void writeLoop() {
        try {
            while (!closed.get() || !queue.isEmpty()) {
                byte[] frame = queue.poll(100, TimeUnit.MILLISECONDS);
                if (frame != null) {
                    stdin.write(frame);
                    if (recycler != null) recycler.accept(frame);
                }
            }
            stdin.flush();
        } catch (IOException | InterruptedException e) {
            if (!closed.get()) {
                LOG.warn("[ReplayVault] video encoder pipe broke: {}", e.getMessage());
            }
        }
    }

    /** Finalizes the mp4. Blocking — call from a worker thread. Returns the output on success. */
    public Path finish() throws IOException, InterruptedException {
        closed.set(true);
        writer.join(10_000);
        try {
            stdin.close();
        } catch (IOException ignored) {
        }
        if (!process.waitFor(60, TimeUnit.SECONDS)) {
            process.destroyForcibly();
            throw new IOException("ffmpeg did not finish in time");
        }
        if (process.exitValue() != 0) {
            throw new IOException("ffmpeg exited with " + process.exitValue());
        }
        if (dropped.get() > 0) {
            LOG.info("[ReplayVault] video finished; {} frame(s) dropped under load", dropped.get());
        }
        if (!Files.isRegularFile(output) || Files.size(output) == 0) {
            throw new IOException("ffmpeg produced no output");
        }
        return output;
    }

    @Override
    public void close() {
        closed.set(true);
        process.destroyForcibly();
    }
}
