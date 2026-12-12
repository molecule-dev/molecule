package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import dev.molecule.BodyParser.*;
import java.io.*;
import java.net.URLEncoder;
import java.util.*;
import java.util.function.*;
import java.util.regex.Pattern;

public final class Uploads {
  public static final Set<String> BLOCKED_UPLOAD_TYPES =
      Set.of(
          "text/html",
          "application/xhtml+xml",
          "application/javascript",
          "text/javascript",
          "application/x-javascript",
          "image/svg+xml",
          "text/xml",
          "application/xml");
  public static final Set<String> INLINE_UPLOAD_TYPES =
      Set.of("image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "text/plain");
  private static final Pattern SCRIPT = Pattern.compile("javascript|ecmascript|jscript|livescript");

  public static String baseUploadType(String mime) {
    return mime.split(";", 2)[0].strip().toLowerCase(Locale.ROOT);
  }

  public static boolean isBlockedUploadType(String mime) {
    String base = baseUploadType(mime), sub = base.substring(base.indexOf('/') + 1);
    return BLOCKED_UPLOAD_TYPES.contains(base)
        || sub.endsWith("+xml")
        || SCRIPT.matcher(sub).find();
  }

  public static boolean isInlineUploadType(String mime) {
    String base = baseUploadType(mime);
    return INLINE_UPLOAD_TYPES.contains(base) || base.matches("(audio|video)/[\\w.+-]+");
  }

  public static final class UploadAbortedError extends RuntimeException {
    private static final long serialVersionUID = 1L;

    public UploadAbortedError() {
      super("Upload was aborted.");
    }
  }

  public static final class UploadRefusedError extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public final String errorKey;
    public final int status;
    public final transient Map<String, Object> values;

    public UploadRefusedError(String key, Map<String, Object> values, String message, int status) {
      super(message);
      this.errorKey = key;
      this.values = values;
      this.status = status;
    }
  }

  public static Optional<UploadRefusedError> blockedTypeRefusal(UploadPartInfo info) {
    if (info.allowActiveTypes() || !isBlockedUploadType(info.mimeType())) return Optional.empty();
    String type = baseUploadType(info.mimeType());
    return Optional.of(
        new UploadRefusedError(
            "uploads.error.fileTypeBlocked",
            Map.of("type", type),
            "Files of type " + type + " cannot be uploaded.",
            415));
  }

  public record SendOptions(String filename, boolean inline, String type, Long size) {}

  private static String disposition(String kind, String filename) {
    if (filename == null || filename.isEmpty()) return kind;
    var name = new StringBuilder();
    var ascii = new StringBuilder();
    for (int i = 0; i < Math.min(200, filename.length()); i++) {
      char c = filename.charAt(i);
      boolean malformed =
          (Character.isLowSurrogate(c)
                  && (i == 0 || !Character.isHighSurrogate(filename.charAt(i - 1))))
              || (Character.isHighSurrogate(c)
                  && (i + 1 >= Math.min(200, filename.length())
                      || !Character.isLowSurrogate(filename.charAt(i + 1))));
      name.append(malformed ? '\ufffd' : c);
      ascii.append(c < 32 || c > 126 || "\"\\%".indexOf(c) >= 0 ? '_' : c);
    }
    String utf =
        URLEncoder.encode(name.toString(), UTF_8)
            .replace("+", "%20")
            .replace("%7E", "~")
            .replace("%21", "!")
            .replace("%27", "'")
            .replace("%28", "(")
            .replace("%29", ")");
    return kind + "; filename=\"" + ascii + "\"; filename*=UTF-8''" + utf;
  }

  public static void sendUpload(
      BiConsumer<String, Object> headers,
      OutputStream output,
      InputStream input,
      SendOptions options)
      throws IOException {
    var o = options == null ? new SendOptions(null, false, null, null) : options;
    boolean inline = o.inline && o.type != null && isInlineUploadType(o.type);
    headers.accept("Content-Type", inline ? baseUploadType(o.type) : "application/octet-stream");
    headers.accept(
        "Content-Disposition", disposition(inline ? "inline" : "attachment", o.filename));
    headers.accept("X-Content-Type-Options", "nosniff");
    headers.accept("Content-Security-Policy", "sandbox; default-src 'none'");
    if (o.size != null) headers.accept("Content-Length", o.size);
    try (input) {
      input.transferTo(output);
      output.flush();
    }
  }

  public interface Provider extends Storage {
    Optional<InputStream> getFile(String id) throws IOException;

    void ping() throws IOException;
  }

  private final BondRegistry registry;

  public Uploads(BondRegistry registry) {
    this.registry = registry;
    registry.expectBond("uploads");
  }

  public void setProvider(Provider provider) {
    registry.bond("uploads", provider);
  }

  public Provider getProvider() {
    return registry
        .get("uploads", Provider.class)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "Upload provider not configured. Call setProvider() first."));
  }

  public boolean hasProvider() {
    return registry.isBonded("uploads");
  }

  public Middleware receiveUploads(UploadOptions options, boolean allowActiveTypes) {
    if (!allowActiveTypes && options.types() != null)
      for (var type : options.types())
        if (isBlockedUploadType(type))
          throw new IllegalArgumentException(
              "receiveUploads() lists "
                  + type
                  + ", a type a browser runs. Pass allowActiveTypes: true to store it, and serve those files with sendUpload().");
    var warned = new java.util.concurrent.atomic.AtomicBoolean();
    return new BodyParser(registry)
        .createUploadParser(
            new UploadOptions(
                options.field(),
                options.maxFileBytes(),
                options.maxFiles(),
                options.types(),
                options.required(),
                options.maxFields(),
                options.maxFieldBytes(),
                () -> {
                  var provider = getProvider();
                  return new Storage() {
                    public StoredUpload upload(
                        String field,
                        InputStream stream,
                        UploadPartInfo info,
                        Consumer<Exception> onError) {
                      return provider.upload(
                          field,
                          stream,
                          allowActiveTypes
                              ? new UploadPartInfo(
                                  info.filename(), info.encoding(), info.mimeType(), true)
                              : info,
                          error -> {
                            if (error instanceof UploadRefusedError refusal
                                && "uploads.error.fileTypeBlocked".equals(refusal.errorKey)) {
                              var log = registry.getLogger();
                              if (warned.getAndSet(true))
                                log.debug(
                                    "uploads: refused another file of a type a browser runs",
                                    refusal.values);
                              else
                                log.warn(
                                    "uploads: refused a file of a type a browser runs; that is the default. Set allowActiveTypes: true only on a route that serves its files as downloads through sendUpload(), never on one that shows them to users (an avatar, a gallery image): there a browser could run the file on your origin. Logged once per route.",
                                    refusal.values);
                            }
                            onError.accept(error);
                          });
                    }

                    public void abortUpload(StoredUpload file) {
                      provider.abortUpload(file);
                    }

                    public void deleteFile(String id) {
                      provider.deleteFile(id);
                    }
                  };
                }));
  }

  public static List<StoredUpload> getUploads(Middleware.Request req, String field) {
    return BodyParser.getParsedUploads(req, field);
  }

  public void discardUploads(Middleware.Request req) {
    var provider = getProvider();
    if (!(req.attributes().get("uploads") instanceof Map<?, ?> fields)) return;
    var failed = new ArrayList<Map<String, Object>>();
    for (var key : fields.keySet()) {
      String field = key.toString();
      var files = new ArrayList<>(getUploads(req, field));
      files.removeIf(
          f -> {
            try {
              provider.deleteFile(f.id());
              return true;
            } catch (RuntimeException e) {
              failed.add(Map.of("id", f.id(), "error", e));
              return false;
            }
          });
      BodyParser.setParsedUploads(req, field, files);
    }
    for (var failure : failed)
      registry.getLogger().warn("uploads: could not remove a file of a failed request", failure);
  }
}
