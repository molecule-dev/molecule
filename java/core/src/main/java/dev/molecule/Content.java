package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.io.*;
import java.util.*;

public final class Content extends RequiredBond<Content.Provider> {
  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record ContentRecord(
      String slug,
      String path,
      Map<String, Object> frontMatter,
      String body,
      boolean draft,
      String date,
      String title) {}

  public record ReadOptions(boolean includeDrafts, List<String> requiredFields) {}

  public record Source(String source, String path) {}

  public static final class ValidationError extends IllegalArgumentException {
    @Serial private static final long serialVersionUID = 1L;
    public final String code = "CONTENT_VALIDATION", path, reason;
    public final Integer line;

    public ValidationError(String path, String reason, Integer line) {
      super(path + (line == null ? "" : ":" + line) + ": " + reason);
      this.path = path;
      this.reason = reason;
      this.line = line;
    }
  }

  public interface Provider {
    String name();

    ContentRecord parse(Source input, ReadOptions options);

    List<ContentRecord> readDirectory(String dir, ReadOptions options) throws IOException;
  }

  public Content(BondRegistry registry) {
    super(
        registry,
        "content",
        Provider.class,
        "Content provider not configured. Bond one first using bond('content', provider).",
        true);
  }

  public ContentRecord parseContent(Source input, ReadOptions options) {
    return getProvider().parse(input, options);
  }

  public List<ContentRecord> readContentDirectory(String directory, ReadOptions options)
      throws IOException {
    return getProvider().readDirectory(directory, options);
  }

  public static boolean isContentValidationError(Object error) {
    return error instanceof ValidationError
        || error instanceof Map<?, ?> m
            && "CONTENT_VALIDATION".equals(m.get("code"))
            && m.get("path") instanceof String;
  }
}
