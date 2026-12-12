package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static java.nio.file.LinkOption.NOFOLLOW_LINKS;
import static java.nio.file.StandardOpenOption.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Audit.*;
import java.io.*;
import java.nio.*;
import java.nio.file.*;
import java.nio.file.attribute.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.stream.Collectors;

public final class FileAudit implements Audit.Provider {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter TIME =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final Path directory;
  private final long maximum;
  private final String prefix;
  private String date;
  private Path current;

  public FileAudit(Path directory, long maximum, String prefix) {
    if (!prefix.matches("[a-zA-Z0-9][a-zA-Z0-9._-]*"))
      throw new IllegalArgumentException(
          "Audit file prefix must be a name without path separators.");
    if (maximum < 1 || maximum > 9007199254740991L)
      throw new IllegalArgumentException("Audit log rotation size must be positive.");
    this.directory = directory;
    this.maximum = maximum;
    this.prefix = prefix;
  }

  public synchronized void log(Entry entry) throws IOException {
    var now = TIME.format(Instant.now());
    var event =
        new Event(
            UUID.randomUUID().toString(),
            entry.actor(),
            entry.action(),
            entry.resource(),
            entry.resourceId(),
            entry.details(),
            entry.ip(),
            entry.userAgent(),
            now);
    var bytes = ByteBuffer.wrap((JSON.writeValueAsString(event) + "\n").getBytes(UTF_8));
    var day = now.substring(0, 10);
    var base = prefix + "-" + day;
    var path = day.equals(date) ? current : directory.resolve(base + ".ndjson");
    if (Files.isRegularFile(path, NOFOLLOW_LINKS)) {
      var size = Files.readAttributes(path, BasicFileAttributes.class, NOFOLLOW_LINKS).size();
      if (size > 0 && size + bytes.remaining() > maximum)
        path =
            directory.resolve(
                base + "-" + System.currentTimeMillis() + System.nanoTime() + ".ndjson");
    }
    var attrs =
        directory.getFileSystem().supportedFileAttributeViews().contains("posix")
            ? new FileAttribute<?>[] {
              PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
            }
            : new FileAttribute<?>[0];
    try (var stream =
        Files.newByteChannel(path, Set.of(WRITE, CREATE, APPEND, NOFOLLOW_LINKS), attrs)) {
      while (bytes.hasRemaining()) stream.write(bytes);
    }
    date = day;
    current = path;
  }

  private static boolean matches(String filter, String value) {
    return filter == null || filter.isEmpty() || filter.equals(value);
  }

  private static boolean include(Query q, Event r, Instant time) {
    return matches(q.actor(), r.actor())
        && matches(q.action(), r.action())
        && matches(q.resource(), r.resource())
        && matches(q.resourceId(), r.resourceId())
        && (q.startDate() == null || !time.isBefore(q.startDate()))
        && (q.endDate() == null || !time.isAfter(q.endDate()));
  }

  private synchronized List<Event> read(Query query) {
    var events = new ArrayList<Event>();
    try (var paths = Files.list(directory)) {
      for (var path : paths.toList()) {
        var name = path.getFileName().toString();
        if (!name.startsWith(prefix)
            || !name.endsWith(".ndjson")
            || !Files.isRegularFile(path, NOFOLLOW_LINKS)) continue;
        try (var reader =
            new BufferedReader(
                new InputStreamReader(Files.newInputStream(path, READ, NOFOLLOW_LINKS), UTF_8))) {
          for (String line; (line = reader.readLine()) != null; ) {
            try {
              var raw = JSON.readTree(line);
              if (raw == null
                  || !raw.path("id").isTextual()
                  || !raw.path("actor").isTextual()
                  || !raw.path("action").isTextual()
                  || !raw.path("resource").isTextual()
                  || !raw.path("timestamp").isTextual()) continue;
              var time = Instant.parse(raw.get("timestamp").textValue());
              var event =
                  new Event(
                      raw.get("id").textValue(),
                      raw.get("actor").textValue(),
                      raw.get("action").textValue(),
                      raw.get("resource").textValue(),
                      raw.path("resourceId").textValue(),
                      raw.hasNonNull("details")
                          ? JSON.convertValue(
                              raw.get("details"),
                              new com.fasterxml.jackson.core.type.TypeReference<
                                  Map<String, Object>>() {})
                          : null,
                      raw.path("ip").textValue(),
                      raw.path("userAgent").textValue(),
                      TIME.format(time));
              if (include(query, event, time)) events.add(event);
            } catch (IOException | DateTimeException | IllegalArgumentException malformed) {
              // A damaged record must not hide valid subsequent lines.
              continue;
            }
          }
        } catch (IOException unavailable) {
          // A file can disappear during rotation.
          continue;
        }
      }
    } catch (IOException unavailable) {
      return List.of();
    }
    events.sort(Comparator.comparing(Event::timestamp).thenComparing(Event::id).reversed());
    return events;
  }

  private static int index(long i, int n) {
    return (int) (i < 0 ? Math.max(n + i, 0) : Math.min(i, n));
  }

  public Page query(Query q) {
    var rows = read(q);
    int n = rows.size(),
        page = q.page() == null ? 1 : q.page(),
        limit = q.perPage() == null ? 20 : q.perPage();
    long offset = (page - 1L) * limit;
    int start = index(offset, n);
    return new Page(
        List.copyOf(rows.subList(start, Math.max(start, index(offset + limit, n)))),
        n,
        page,
        limit,
        limit == 0 ? null : Math.ceilDiv(n, limit));
  }

  private static String escape(String text) {
    if (text == null) return "";
    if (text.contains("\"") || text.contains(",") || text.contains("\r") || text.contains("\n"))
      return "\"" + text.replace("\"", "\"\"") + "\"";
    return text;
  }

  private static String pretty(JsonNode node, String indent) throws IOException {
    if (!node.isContainerNode() || node.isEmpty()) return JSON.writeValueAsString(node);
    var next = indent + "  ";
    var parts =
        new StringJoiner(
            ",\n",
            (node.isArray() ? "[" : "{") + "\n",
            "\n" + indent + (node.isArray() ? "]" : "}"));
    if (node.isArray()) for (var value : node) parts.add(next + pretty(value, next));
    else
      for (var entry : node.properties())
        parts.add(
            next + JSON.writeValueAsString(entry.getKey()) + ": " + pretty(entry.getValue(), next));
    return parts.toString();
  }

  public byte[] export(Query q, Format format) throws IOException {
    var rows = read(q);
    if (format == Format.json) return pretty(JSON.valueToTree(rows), "").getBytes(UTF_8);
    var lines =
        new StringJoiner("\n")
            .add("id,actor,action,resource,resourceId,details,ip,userAgent,timestamp");
    for (var row : rows)
      lines.add(
          Arrays.asList(
                  row.id(),
                  row.actor(),
                  row.action(),
                  row.resource(),
                  row.resourceId(),
                  row.details() == null ? null : JSON.writeValueAsString(row.details()),
                  row.ip(),
                  row.userAgent(),
                  row.timestamp())
              .stream()
              .map(FileAudit::escape)
              .collect(Collectors.joining(",")));
    return lines.toString().getBytes(UTF_8);
  }
}
