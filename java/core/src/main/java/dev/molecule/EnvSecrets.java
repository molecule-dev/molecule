package dev.molecule;

import java.io.*;
import java.nio.file.*;
import java.nio.file.attribute.*;
import java.util.*;
import java.util.regex.*;

/** Layered dotenv provider. The supplied map is application-local and must be writable. */
public class EnvSecrets implements Secrets.Writable {
  private final List<Path> layers;
  private final boolean override;
  private final Map<String, String> environment;
  private Map<String, String> cache;

  public EnvSecrets(List<Path> layers, boolean override, Map<String, String> environment) {
    if (layers.isEmpty()) throw new IllegalArgumentException("Expected an environment file");
    this.layers = List.copyOf(layers);
    this.override = override;
    this.environment = environment;
  }

  public String name() {
    return "env";
  }

  public boolean isAvailable() {
    return true;
  }

  private static final Pattern ESCAPE = Pattern.compile("\\\\([nrt\"\\\\])");

  private static Map<String, String> read(Path file) throws IOException {
    var data = new LinkedHashMap<String, String>();
    List<String> lines;
    try {
      lines = Files.readAllLines(file);
    } catch (NoSuchFileException absent) {
      return data;
    }
    for (String line : lines) {
      var text = line.strip();
      int split = text.indexOf('=');
      if (text.startsWith("#") || split < 1) continue;
      String key = text.substring(0, split).strip(), value = text.substring(split + 1).strip();
      boolean quoted = value.startsWith("\"");
      if (quoted && value.endsWith("\"") || value.startsWith("'") && value.endsWith("'"))
        value = value.length() < 2 ? "" : value.substring(1, value.length() - 1);
      if (quoted)
        value =
            ESCAPE
                .matcher(value)
                .replaceAll(
                    m ->
                        Matcher.quoteReplacement(
                            switch (m.group(1)) {
                              case "n" -> "\n";
                              case "r" -> "\r";
                              case "t" -> "\t";
                              default -> m.group(1);
                            }));
      data.put(key, value);
    }
    return data;
  }

  private static String serialize(Map<String, String> data) {
    var lines = new StringJoiner("\n", "", "\n");
    data.forEach(
        (key, value) -> {
          String encoded = value;
          if (value
              .chars()
              .anyMatch(
                  c ->
                      Character.isWhitespace(c)
                          || Character.isSpaceChar(c)
                          || "\"'#\\".indexOf(c) >= 0))
            encoded =
                "\""
                    + value
                        .replace("\\", "\\\\")
                        .replace("\n", "\\n")
                        .replace("\r", "\\r")
                        .replace("\t", "\\t")
                        .replace("\"", "\\\"")
                    + "\"";
          lines.add(key + "=" + encoded);
        });
    return lines.toString();
  }

  private Map<String, String> load() throws IOException {
    if (cache == null) {
      var values = new LinkedHashMap<String, String>();
      for (var path : layers) values.putAll(read(path));
      cache = values;
    }
    return cache;
  }

  public synchronized Optional<String> get(String key) throws IOException {
    if (!override && environment.containsKey(key)) return Optional.ofNullable(environment.get(key));
    return Optional.ofNullable(load().getOrDefault(key, environment.get(key)));
  }

  public synchronized Map<String, String> getMany(List<String> keys) throws IOException {
    load();
    var result = new LinkedHashMap<String, String>();
    for (var key : keys) result.put(key, get(key).orElse(null));
    return result;
  }

  public synchronized void syncToEnv(List<String> keys, Map<String, String> target)
      throws IOException {
    var file = load();
    for (var key : keys)
      if (file.containsKey(key) && (override || !environment.containsKey(key))) {
        target.put(key, file.get(key));
        environment.put(key, file.get(key));
      }
  }

  public void set(String key, String value) throws IOException {
    update(key, Objects.requireNonNull(value));
  }

  public void delete(String key) throws IOException {
    update(key, null);
  }

  private synchronized void update(String key, String value) throws IOException {
    if (!key.matches("[a-zA-Z_][a-zA-Z_0-9]*"))
      throw new IllegalArgumentException("Invalid environment variable name.");
    if (value != null && value.indexOf(0) >= 0)
      throw new IllegalArgumentException("Environment variables cannot contain NUL.");
    Path target = layers.getLast().toAbsolutePath();
    if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)) target = target.toRealPath();
    var data = read(target);
    if (value == null) data.remove(key);
    else data.put(key, value);
    var attributes =
        target.getFileSystem().supportedFileAttributeViews().contains("posix")
            ? new FileAttribute<?>[] {
              PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
            }
            : new FileAttribute<?>[0];
    var temp = Files.createTempFile(target.getParent(), ".env-", ".tmp", attributes);
    try {
      Files.writeString(temp, serialize(data));
      Files.move(temp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    } finally {
      Files.deleteIfExists(temp);
    }
    cache = null;
    if (value == null) environment.remove(key);
    else environment.put(key, value);
  }
}
