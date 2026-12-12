package dev.molecule;

import java.util.*;
import java.util.concurrent.CompletionStage;
import java.util.function.*;

public final class BodyParser extends Middleware.Binding<BodyParser.JsonFactory> {
  public static final int DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024,
      DEFAULT_MAX_FIELDS = 20,
      DEFAULT_MAX_FIELD_BYTES = 64 * 1024;
  private static final String UPLOAD_FACTORY = "middleware:body-parser:upload-factory";

  public record JsonOptions(Object limit, Boolean strict, List<String> type) {}

  public interface JsonFactory {
    Middleware create(JsonOptions options);
  }

  public record UploadPartInfo(
      String filename, String encoding, String mimeType, boolean allowActiveTypes) {
    public UploadPartInfo(String filename, String encoding, String mimeType) {
      this(filename, encoding, mimeType, false);
    }
  }

  public record StoredUpload(
      String id,
      CompletionStage<Void> uploadPromise,
      String fieldname,
      String filename,
      String encoding,
      String mimetype,
      java.util.concurrent.atomic.AtomicLong bytes) {
    public StoredUpload(String id, CompletionStage<Void> uploadPromise) {
      this(id, uploadPromise, null, null, null, null, new java.util.concurrent.atomic.AtomicLong());
    }

    public long size() {
      return bytes.get();
    }

    public boolean uploaded() {
      return uploadPromise != null
          && uploadPromise.toCompletableFuture().state()
              == java.util.concurrent.Future.State.SUCCESS;
    }
  }

  public interface Storage {
    StoredUpload upload(
        String fieldname,
        java.io.InputStream stream,
        UploadPartInfo info,
        Consumer<Exception> onError);

    void abortUpload(StoredUpload file);

    void deleteFile(String id);
  }

  public record UploadOptions(
      String field,
      Long maxFileBytes,
      Integer maxFiles,
      List<String> types,
      Boolean required,
      Integer maxFields,
      Integer maxFieldBytes,
      Supplier<Storage> storage) {}

  public interface UploadFactory {
    Middleware create(UploadOptions options);
  }

  public BodyParser(BondRegistry registry) {
    super(registry, "body-parser", "body parser", "json-factory", "JSON parser", JsonFactory.class);
  }

  public void setBodyParser(Middleware handler) {
    set(handler);
  }

  public Middleware getBodyParser() {
    return get();
  }

  public boolean hasBodyParser() {
    return has();
  }

  public void setJsonParserFactory(JsonFactory factory) {
    setFactory(factory);
  }

  public Optional<JsonFactory> getJsonParserFactory() {
    return factory();
  }

  public Middleware createJsonParser(JsonOptions options) {
    return requireFactory().create(options);
  }

  public void bodyParser(Middleware.Request req, Middleware.Response res, Middleware.Next next) {
    get().handle(req, res, next);
  }

  public void setUploadParserFactory(UploadFactory factory) {
    registry.bond(UPLOAD_FACTORY, factory);
  }

  public Optional<UploadFactory> getUploadParserFactory() {
    return registry.get(UPLOAD_FACTORY, UploadFactory.class);
  }

  public Middleware createUploadParser(UploadOptions options) {
    return new Middleware() {
      private Middleware parser;

      private synchronized Middleware resolve() {
        if (parser == null)
          parser = getUploadParserFactory().map(f -> f.create(options)).orElse(null);
        return parser;
      }

      public void handle(Request request, Response response, Next next) {
        Middleware resolved = resolve();
        if (resolved == null)
          next.proceed(
              new IllegalStateException(
                  "No upload parser factory has been bonded. Install a body parser bond (e.g., @molecule/api-middleware-body-parser-express) and call setUploadParserFactory()."));
        else resolved.handle(request, response, next);
      }
    };
  }

  public static void setParsedUploads(
      Middleware.Request request, String field, List<StoredUpload> files) {
    var entries = new LinkedHashMap<String, Object>();
    if (request.attributes().get("uploads") instanceof Map<?, ?> m)
      m.forEach((k, v) -> entries.put(k.toString(), v));
    entries.put(field, files);
    request.attributes().put("uploads", entries);
  }

  public static List<StoredUpload> getParsedUploads(Middleware.Request request, String field) {
    if (request == null || !(request.attributes().get("uploads") instanceof Map<?, ?> entries))
      return List.of();
    var files = new ArrayList<StoredUpload>();
    entries.forEach(
        (k, v) -> {
          if ((field == null || field.equals(k)) && v instanceof List<?> list)
            for (var file : list) files.add(StoredUpload.class.cast(file));
        });
    return files;
  }
}
