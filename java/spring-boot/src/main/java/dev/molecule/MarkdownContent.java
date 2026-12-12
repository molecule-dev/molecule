package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.Content.*;
import java.io.*;
import java.nio.file.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.regex.Pattern;
import org.snakeyaml.engine.v2.api.*;
import org.snakeyaml.engine.v2.exceptions.*;
import org.snakeyaml.engine.v2.schema.CoreSchema;

public final class MarkdownContent implements Content.Provider {
  public static final Pattern SLUG_RE = Pattern.compile("^[a-z0-9][a-z0-9-]*$");
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private static final LoadSettings SETTINGS =
      LoadSettings.builder()
          .setSchema(new CoreSchema())
          .setAllowDuplicateKeys(false)
          .setMaxAliasesForCollections(50)
          .build();

  public record Config(
      List<String> extensions,
      boolean recursive,
      boolean slugFromFile,
      String draftField,
      String dateField) {}

  public record Split(String yaml, String body, int bodyLine) {}

  private final Config config;

  public MarkdownContent() {
    this(new Config(List.of(".md", ".markdown"), true, false, "draft", "date"));
  }

  public MarkdownContent(Config config) {
    this.config = config;
  }

  public String name() {
    return "markdown";
  }

  public static ValidationError contentError(String path, String reason, Integer line) {
    return new ValidationError(path, reason, line);
  }

  public static Split splitFrontMatter(String source, String path) {
    String text = source.replaceFirst("^\uFEFF", "");
    String[] lines = text.split("\\r?\\n", -1);
    if (!lines[0].strip().equals("---")) return new Split(null, text, 1);
    int end = 1;
    while (end < lines.length && !lines[end].strip().equals("---")) end++;
    if (end == lines.length)
      throw contentError(path, "front matter opened with --- but never closed", 1);
    int start = end + 1;
    if (start < lines.length && lines[start].isEmpty()) start++;
    return new Split(
        String.join("\n", Arrays.copyOfRange(lines, 1, end)),
        String.join("\n", Arrays.copyOfRange(lines, start, lines.length)),
        start + 1);
  }

  public static Map<String, Object> parseFrontMatter(String yaml, String path) {
    if (yaml == null || yaml.isBlank()) return Map.of();
    Object loaded;
    try {
      loaded = new Load(SETTINGS).loadFromString(yaml);
    } catch (MarkedYamlEngineException e) {
      throw contentError(
          path,
          "front matter is not valid YAML: " + e.getProblem(),
          e.getProblemMark().map(m -> m.getLine() + 2).orElse(1));
    } catch (YamlEngineException e) {
      throw contentError(
          path,
          "front matter is not valid YAML: " + e.getMessage().lines().findFirst().orElse(""),
          null);
    }
    if (!(loaded instanceof Map<?, ?> m))
      throw contentError(path, "front matter must be a YAML mapping (key: value lines)", 2);
    var fields = new LinkedHashMap<String, Object>();
    m.forEach((key, value) -> fields.put(String.valueOf(key), value));
    return fields;
  }

  private static String date(Object raw, String path, String field) {
    if (raw == null || "".equals(raw)) return null;
    String text = String.valueOf(raw);
    try {
      if (text.matches("\\d{4}-\\d{2}-\\d{2}"))
        return ISO.format(LocalDate.parse(text).atStartOfDay(ZoneOffset.UTC));
      if (text.matches(".*T\\d\\d:\\d\\d(:\\d\\d(\\.\\d+)?)?"))
        return ISO.format(LocalDateTime.parse(text).toInstant(ZoneOffset.UTC));
      return ISO.format(OffsetDateTime.parse(text).toInstant());
    } catch (DateTimeException e) {
      try {
        throw contentError(
            path, field + " is not a date: " + new ObjectMapper().writeValueAsString(raw), null);
      } catch (com.fasterxml.jackson.core.JsonProcessingException ex) {
        throw new IllegalArgumentException(ex);
      }
    }
  }

  public ContentRecord parse(Source input, ReadOptions options) {
    String path = input.path();
    var split = splitFrontMatter(input.source(), path);
    var fields = parseFrontMatter(split.yaml, path);
    if (options != null && options.requiredFields() != null)
      for (var field : options.requiredFields()) {
        var value = fields.get(field);
        if (value == null || value instanceof String s && s.isBlank())
          throw contentError(
              path, "required front-matter field \"" + field + "\" is missing or empty", null);
      }
    String filename = Path.of(path).getFileName().toString();
    int dot = filename.lastIndexOf('.');
    String slug = (dot > 0 ? filename.substring(0, dot) : filename).toLowerCase(Locale.ROOT);
    if (!config.slugFromFile && fields.containsKey("slug")) {
      if (!(fields.get("slug") instanceof String s))
        throw contentError(path, "slug must be a string", null);
      slug = s;
    }
    if (!SLUG_RE.matcher(slug).matches())
      throw contentError(
          path,
          "slug \""
              + slug
              + "\" is not lowercase letters, digits and hyphens starting with a letter or digit",
          null);
    Object draft = fields.get(config.draftField);
    if (fields.containsKey(config.draftField) && !(draft instanceof Boolean))
      throw contentError(path, config.draftField + " must be true or false", null);
    return new ContentRecord(
        slug,
        path,
        fields,
        split.body,
        Boolean.TRUE.equals(draft),
        date(fields.get(config.dateField), path, config.dateField),
        fields.get("title") instanceof String title ? title : null);
  }

  public List<ContentRecord> readDirectory(String dir, ReadOptions options) throws IOException {
    var root = Path.of(dir);
    if (!Files.exists(root))
      throw contentError(
          dir,
          "content directory cannot be read: ENOENT: no such file or directory, stat '" + dir + "'",
          null);
    if (!Files.isDirectory(root)) throw contentError(dir, "content path is not a directory", null);
    var seen = new HashMap<String, String>();
    var records = new ArrayList<ContentRecord>();
    try (var files = Files.walk(root, config.recursive ? Integer.MAX_VALUE : 1)) {
      for (var file :
          files.filter(p -> Files.isRegularFile(p, LinkOption.NOFOLLOW_LINKS)).sorted().toList()) {
        var name = file.getFileName().toString();
        int dot = name.lastIndexOf('.');
        if (dot <= 0
            || config.extensions.stream()
                .noneMatch(ext -> name.substring(dot).equalsIgnoreCase(ext))) continue;
        var item = parse(new Source(Files.readString(file), file.toString()), options);
        var other = seen.put(item.slug(), item.path());
        if (other != null)
          throw contentError(
              item.path(), "slug \"" + item.slug() + "\" is already used by " + other, null);
        if (!item.draft() || options != null && options.includeDrafts()) records.add(item);
      }
    }
    records.sort(
        Comparator.comparing(ContentRecord::date, Comparator.nullsLast(Comparator.reverseOrder()))
            .thenComparing(ContentRecord::slug));
    return records;
  }
}
