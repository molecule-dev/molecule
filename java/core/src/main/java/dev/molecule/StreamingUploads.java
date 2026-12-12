package dev.molecule;

import dev.molecule.BodyParser.*;
import java.io.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

/** Streams on virtual threads. A cancelled write cannot publish a successful completion. */
public abstract class StreamingUploads implements Uploads.Provider {
  private final ConcurrentMap<String, InputStream> pending = new ConcurrentHashMap<>();

  protected abstract void write(String id, InputStream source, String mime) throws IOException;

  protected String newId() {
    return UUID.randomUUID().toString();
  }

  private static String clip(String value, int n) {
    return value == null ? "" : value.substring(0, Math.min(value.length(), n));
  }

  @Override
  public StoredUpload upload(
      String field, InputStream stream, UploadPartInfo info, Consumer<Exception> onError) {
    String id = newId();
    var refusal = Uploads.blockedTypeRefusal(info);
    var done = new CompletableFuture<Void>();
    var bytes = new AtomicLong();
    var file =
        new StoredUpload(
            id,
            refusal.isPresent() ? null : done,
            field,
            clip(info.filename(), 1023),
            clip(info.encoding(), 1023),
            clip(info.mimeType(), 255),
            bytes);
    if (refusal.isPresent()) {
      try {
        stream.close();
      } catch (IOException ex) {
        refusal.get().addSuppressed(ex);
      }
      onError.accept(refusal.get());
      return file;
    }
    var counted =
        new FilterInputStream(stream) {
          @Override
          public int read() throws IOException {
            int ch = super.read();
            if (ch != -1) bytes.incrementAndGet();
            return ch;
          }

          @Override
          public int read(byte[] b, int off, int len) throws IOException {
            int count = super.read(b, off, len);
            if (count > 0) bytes.addAndGet(count);
            return count;
          }
        };
    pending.put(id, counted);
    Thread.startVirtualThread(
        () -> {
          try {
            try (counted) {
              write(id, counted, file.mimetype());
            }
            if (!done.complete(null)) deleteFile(id);
          } catch (Exception e) {
            try {
              deleteFile(id);
            } catch (RuntimeException cleanup) {
              e.addSuppressed(cleanup);
            }
            if (done.completeExceptionally(e)) onError.accept(e);
          } finally {
            pending.remove(id);
          }
        });
    return file;
  }

  @Override
  public void abortUpload(StoredUpload file) {
    var active = pending.get(file.id());
    if (active == null || file.uploadPromise() == null) return;
    var aborted = new Uploads.UploadAbortedError();
    if (file.uploadPromise().toCompletableFuture().completeExceptionally(aborted))
      try {
        active.close();
      } catch (IOException e) {
        aborted.addSuppressed(e);
      }
  }
}
