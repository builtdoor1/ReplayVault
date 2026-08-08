package replayvault.upload;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.net.http.HttpRequest;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.function.LongConsumer;

/**
 * A fixed-length body publisher that reports bytes as they are read off disk, so the HUD can show
 * live progress without the upload ever touching the client thread.
 */
final class ProgressBodyPublisher {

    static HttpRequest.BodyPublisher of(Path file, LongConsumer onBytesRead) throws IOException {
        long size = Files.size(file);
        HttpRequest.BodyPublisher stream = HttpRequest.BodyPublishers.ofInputStream(() -> {
            try {
                return new CountingInputStream(Files.newInputStream(file), onBytesRead);
            } catch (IOException e) {
                throw new UncheckedIOException(e);
            }
        });
        return HttpRequest.BodyPublishers.fromPublisher(stream, size);
    }

    private static final class CountingInputStream extends FilterInputStream {
        private final LongConsumer onBytes;

        CountingInputStream(InputStream in, LongConsumer onBytes) {
            super(in);
            this.onBytes = onBytes;
        }

        @Override
        public int read() throws IOException {
            int b = super.read();
            if (b >= 0) onBytes.accept(1);
            return b;
        }

        @Override
        public int read(byte[] buf, int off, int len) throws IOException {
            int n = super.read(buf, off, len);
            if (n > 0) onBytes.accept(n);
            return n;
        }
    }

    private ProgressBodyPublisher() {
    }
}
