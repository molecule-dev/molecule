package dev.molecule;

import static java.nio.file.LinkOption.NOFOLLOW_LINKS;

import java.io.*;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.*;

public final class FileUploads extends StreamingUploads {
  private final Path root;

  public FileUploads(Path root) throws IOException {
    this.root = root.toAbsolutePath().normalize();
    if (Files.notExists(this.root)) {
      Files.createDirectories(this.root);
      Files.writeString(this.root.resolve(".gitignore"), "*\n", StandardOpenOption.CREATE_NEW);
    }
    ping();
  }

  @Override
  public void ping() throws IOException {
    if (!Files.isDirectory(root, NOFOLLOW_LINKS) || !Files.isWritable(root))
      throw new IOException("Upload directory is unavailable");
  }

  private Optional<Path> entry(String id) throws IOException {
    if (id == null || !id.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))
      return Optional.empty();
    Path path = root.resolve(id);
    try {
      return Files.readAttributes(path, BasicFileAttributes.class, NOFOLLOW_LINKS).isRegularFile()
          ? Optional.of(path)
          : Optional.empty();
    } catch (NoSuchFileException e) {
      return Optional.empty();
    }
  }

  @Override
  protected void write(String id, InputStream stream, String mime) throws IOException {
    Path part = Files.createTempFile(root, ".partial-", ".tmp");
    try {
      try (OutputStream out = Files.newOutputStream(part, NOFOLLOW_LINKS)) {
        stream.transferTo(out);
      }
      Files.move(part, root.resolve(id));
    } finally {
      Files.deleteIfExists(part);
    }
  }

  @Override
  public Optional<InputStream> getFile(String id) throws IOException {
    var path = entry(id);
    if (path.isEmpty()) return Optional.empty();
    try {
      return Optional.of(Files.newInputStream(path.get(), NOFOLLOW_LINKS));
    } catch (NoSuchFileException ex) {
      return Optional.empty();
    }
  }

  public InputStream getFileStream(String id) throws IOException {
    if (id == null || !id.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))
      throw new IllegalArgumentException("Invalid file ID");
    var path = entry(id);
    if (path.isEmpty()) throw new NoSuchFileException(id);
    return Files.newInputStream(path.get(), NOFOLLOW_LINKS);
  }

  @Override
  public void deleteFile(String id) {
    try {
      var path = entry(id);
      if (path.isPresent()) Files.deleteIfExists(path.get());
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }
}
