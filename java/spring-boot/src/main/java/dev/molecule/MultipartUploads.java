package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.BodyParser.*;
import jakarta.servlet.*;
import jakarta.servlet.http.Part;
import java.io.*;
import java.math.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;

public final class MultipartUploads implements UploadFactory {
  private static final ObjectMapper JSON = new ObjectMapper();

  public static String formatByteLimit(long bytes) {
    if (bytes < 1024) return bytes + " B";
    boolean mb = bytes >= 1024 * 1024;
    return BigDecimal.valueOf(bytes)
            .divide(BigDecimal.valueOf(mb ? 1048576 : 1024), 1, RoundingMode.HALF_UP)
            .stripTrailingZeros()
            .toPlainString()
        + (mb ? " MB" : " KB");
  }

  public static boolean acceptsType(List<String> types, String type) {
    if (types == null || types.isEmpty()) return true;
    String base = Uploads.baseUploadType(type);
    for (String item : types) {
      String value = item.strip().toLowerCase(Locale.ROOT);
      if (value.endsWith("/*")
          ? base.startsWith(value.substring(0, value.length() - 1))
          : base.equals(value)) return true;
    }
    return false;
  }

  private static Uploads.UploadRefusedError refuse(int status, String key, String text) {
    return new Uploads.UploadRefusedError("middleware.error." + key, Map.of(), text, status);
  }

  private static Uploads.UploadRefusedError tooLarge() {
    return refuse(413, "payloadTooLarge", "The request is too large.");
  }

  private static void discard(Storage storage, List<StoredUpload> files) {
    for (var file : files) {
      try {
        if (!file.uploaded()) storage.abortUpload(file);
        if (file.uploaded()) storage.deleteFile(file.id());
      } catch (RuntimeException e) {
        System.getLogger(MultipartUploads.class.getName())
            .log(System.Logger.Level.WARNING, "Could not discard uploaded file", e);
      }
    }
  }

  public Middleware create(UploadOptions options) {
    int maxFiles = Objects.requireNonNullElse(options.maxFiles(), 1);
    long maxBytes =
        Objects.requireNonNullElse(
            options.maxFileBytes(), (long) BodyParser.DEFAULT_MAX_FILE_BYTES);
    int maxFields = Objects.requireNonNullElse(options.maxFields(), BodyParser.DEFAULT_MAX_FIELDS);
    int maxFieldBytes =
        Objects.requireNonNullElse(options.maxFieldBytes(), BodyParser.DEFAULT_MAX_FIELD_BYTES);
    String field = options.field();
    return (request, response, next) -> {
      var req = ((ServletMiddleware.Incoming) request).request();
      var res = ((ServletMiddleware.Outgoing) response).response();
      var fields = new LinkedHashMap<String, String>();
      var files = new ArrayList<StoredUpload>();
      var type = req.getContentType();
      Storage storage = null;
      try {
        if (type == null || !type.matches("(?i)^multipart/form-data(?:\\s*;.*)?$"))
          throw refuse(
              415,
              "notMultipart",
              "Send the file as multipart/form-data in the \"" + field + "\" field.");
        storage = options.storage().get();
        Collection<Part> parts;
        try {
          parts = req.getParts();
        } catch (IllegalStateException limit) {
          throw tooLarge();
        } catch (ServletException | IOException invalid) {
          throw refuse(400, "badRequest", "Bad request.");
        }
        int count = 0;
        for (var part : parts) {
          String key = part.getName();
          if (part.getSubmittedFileName() == null) {
            if (++count > maxFields || part.getSize() > maxFieldBytes) throw tooLarge();
            try (var input = part.getInputStream()) {
              fields.put(key, new String(input.readAllBytes(), StandardCharsets.UTF_8));
            }
            continue;
          }
          if (!field.equals(key))
            throw refuse(
                400,
                "unexpectedFile",
                "Send the file in the \"" + field + "\" field, not \"" + key + "\".");
          if (files.size() >= maxFiles)
            throw refuse(413, "tooManyFiles", "Too many files. The limit is " + maxFiles + ".");
          String mime =
              Uploads.baseUploadType(
                  Objects.requireNonNullElse(part.getContentType(), "application/octet-stream"));
          if (!acceptsType(options.types(), mime))
            throw refuse(
                415,
                "fileTypeNotAllowed",
                "This file type is not allowed. Allowed types: "
                    + String.join(", ", options.types())
                    + ".");
          if (part.getSize() > maxBytes)
            throw refuse(
                413, "fileTooLarge", "The file is larger than " + formatByteLimit(maxBytes) + ".");
          var name = part.getSubmittedFileName().replace('\\', '/');
          var info =
              new UploadPartInfo(
                  name.substring(name.lastIndexOf('/') + 1),
                  Objects.requireNonNullElse(part.getHeader("Content-Transfer-Encoding"), "7bit"),
                  mime);
          var failed = new AtomicReference<Exception>();
          try (var input = part.getInputStream()) {
            var stored = storage.upload(key, input, info, failed::set);
            files.add(stored);
            if (stored.uploadPromise() != null) stored.uploadPromise().toCompletableFuture().join();
            if (failed.get() != null) throw failed.get();
          }
        }
        if (files.isEmpty() && !Boolean.FALSE.equals(options.required()))
          throw refuse(400, "fileMissing", "Send a file in the \"" + field + "\" field.");
      } catch (Exception error) {
        if (storage != null) discard(storage, files);
        Throwable cause = error instanceof CompletionException ? error.getCause() : error;
        if (cause instanceof Uploads.UploadRefusedError rejected
            && rejected.status >= 400
            && rejected.status < 500) {
          res.setStatus(rejected.status);
          res.setContentType("application/json");
          try {
            res.getOutputStream()
                .write(
                    JSON.writeValueAsBytes(
                        Map.of("errorKey", rejected.errorKey, "error", rejected.getMessage())));
          } catch (IOException io) {
            next.proceed(io);
          }
        } else next.proceed(cause);
        return;
      }
      request.attributes().put("body", fields);
      BodyParser.setParsedUploads(request, field, files);
      Storage current = storage;
      response.onFinish(
          () -> {
            if (response.statusCode() >= 400
                || Boolean.TRUE.equals(request.attributes().get("upload.failure")))
              discard(
                  current,
                  BodyParser.getParsedUploads(request, field).stream()
                      .filter(files::contains)
                      .toList());
          });
      next.proceed();
    };
  }
}
