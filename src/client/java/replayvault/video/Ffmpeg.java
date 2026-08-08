package replayvault.video;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Locates (or downloads, with explicit consent via /rvault ffmpeg) the ffmpeg binary used to
 * encode clip videos. Pure Java — no Minecraft types — so it stays headless-testable.
 */
public final class Ffmpeg {
    private static final Logger LOG = LoggerFactory.getLogger("replayvault");
    // Stable "latest release, essentials" build; ffmpeg.exe is extracted from the zip.
    private static final String DOWNLOAD_URL = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";

    private static volatile String resolved;
    private static volatile long lastFailedProbeMs;
    /** Set once at mod init (config dir); tests point it at a temp dir. */
    public static volatile Path baseDir = Path.of(System.getProperty("java.io.tmpdir"));

    /**
     * Returns the ffmpeg executable to use, or null if none is available yet. Probing spawns a
     * process, so a negative result is cached for 60 s — the record key must never stall on it.
     */
    public static String locate() {
        String cached = resolved;
        if (cached != null) return cached;
        if (System.currentTimeMillis() - lastFailedProbeMs < 60_000) return null;
        Path downloaded = downloadedPath();
        if (Files.isRegularFile(downloaded) && probe(downloaded.toString())) {
            return resolved = downloaded.toString();
        }
        if (probe("ffmpeg")) {
            return resolved = "ffmpeg";
        }
        lastFailedProbeMs = System.currentTimeMillis();
        return null;
    }

    public static boolean probe(String executable) {
        try {
            Process p = new ProcessBuilder(executable, "-version")
                    .redirectErrorStream(true)
                    .start();
            p.getInputStream().readAllBytes();
            return p.waitFor(10, TimeUnit.SECONDS) && p.exitValue() == 0;
        } catch (Exception e) {
            return false;
        }
    }

    public static Path downloadedPath() {
        return baseDir.resolve("ffmpeg").resolve("ffmpeg.exe");
    }

    /**
     * Downloads ffmpeg (~90 MB zip from gyan.dev, the build the Replay Mod's own docs point
     * Windows users at) and extracts just ffmpeg.exe. Blocking — call from a worker thread.
     */
    public static void download(Consumer<String> progress) throws IOException, InterruptedException {
        progress.accept("downloading ffmpeg…");
        Path dir = downloadedPath().getParent();
        Files.createDirectories(dir);
        Path zip = dir.resolve("ffmpeg-download.zip");
        java.net.http.HttpClient http = java.net.http.HttpClient.newBuilder()
                .followRedirects(java.net.http.HttpClient.Redirect.NORMAL)
                .build();
        java.net.http.HttpRequest request = java.net.http.HttpRequest.newBuilder(java.net.URI.create(DOWNLOAD_URL)).build();
        java.net.http.HttpResponse<Path> response =
                http.send(request, java.net.http.HttpResponse.BodyHandlers.ofFile(zip));
        if (response.statusCode() != 200) {
            throw new IOException("ffmpeg download failed: HTTP " + response.statusCode());
        }
        progress.accept("extracting ffmpeg…");
        boolean found = false;
        try (ZipInputStream in = new ZipInputStream(Files.newInputStream(zip))) {
            ZipEntry entry;
            while ((entry = in.getNextEntry()) != null) {
                if (entry.getName().endsWith("bin/ffmpeg.exe")) {
                    Files.copy(in, downloadedPath(), StandardCopyOption.REPLACE_EXISTING);
                    found = true;
                    break;
                }
            }
        } finally {
            Files.deleteIfExists(zip);
        }
        if (!found) throw new IOException("ffmpeg.exe not found inside the downloaded archive");
        if (!probe(downloadedPath().toString())) throw new IOException("downloaded ffmpeg failed to run");
        resolved = null; // re-resolve on next locate()
        progress.accept("ffmpeg ready");
        LOG.info("[ReplayVault] ffmpeg installed at {}", downloadedPath());
    }

    /** Best-effort first-frame JPEG for the site's thumbnail/poster. */
    public static boolean extractThumbnail(String ffmpeg, Path mp4, Path jpgOut) {
        try {
            Process p = new ProcessBuilder(ffmpeg, "-hide_banner", "-loglevel", "error",
                    "-ss", "0.5", "-i", mp4.toString(),
                    "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "5", "-y", jpgOut.toString())
                    .redirectErrorStream(true)
                    .start();
            p.getInputStream().readAllBytes();
            return p.waitFor(30, TimeUnit.SECONDS) && p.exitValue() == 0 && Files.isRegularFile(jpgOut);
        } catch (Exception e) {
            LOG.debug("[ReplayVault] thumbnail extraction failed", e);
            return false;
        }
    }

    public static List<String> encodeCommand(String ffmpeg, int width, int height, int fps,
                                             String pixelFormat, boolean verticalFlip, Path out) {
        List<String> cmd = new java.util.ArrayList<>(List.of(
                ffmpeg, "-hide_banner", "-loglevel", "error",
                "-f", "rawvideo",
                "-pixel_format", pixelFormat,
                "-video_size", width + "x" + height,
                "-framerate", String.valueOf(fps),
                "-i", "pipe:0"));
        if (verticalFlip) {
            cmd.add("-vf");
            cmd.add("vflip");
        }
        cmd.addAll(List.of(
                "-c:v", "libx264",
                "-preset", "veryfast",
                "-crf", "23",
                "-pix_fmt", "yuv420p",
                "-movflags", "+faststart",
                "-y", out.toString()));
        return cmd;
    }

    private Ffmpeg() {
    }
}
