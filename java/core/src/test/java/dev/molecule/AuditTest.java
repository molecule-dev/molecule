package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Audit.*;
import java.nio.file.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class AuditTest {
  @TempDir Path directory;

  @Test
  void sharedFiles() throws Exception {
    var mapper = new ObjectMapper();
    var api = new Audit(new BondRegistry());
    var out = new ArrayList<Object>();
    out.add(api.hasProvider());
    out.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    out.add(
        assertThrows(
                IllegalArgumentException.class, () -> new FileAudit(directory, 100, "../escape"))
            .getMessage());
    out.add(
        assertThrows(IllegalArgumentException.class, () -> new FileAudit(directory, 0, "safe"))
            .getMessage());
    var provider = new FileAudit(directory, 1, "audit");
    api.setProvider(provider);
    out.add(api.hasProvider());
    out.add(api.getProvider() == provider);
    var entry =
        new Entry(
            "java",
            "create",
            "book",
            "1",
            Map.of("notes", "café, \"quoted\"\nnext"),
            "::1",
            "agent,\r\n\"x\"");
    api.log(entry);
    api.log(new Entry("other", "read", "folder", null, null, null, null));
    try (var paths = Files.list(directory)) {
      var files = paths.toList();
      assertEquals(2, files.size());
      for (var path : files)
        if (Files.getFileStore(path).supportsFileAttributeView("posix"))
          assertEquals(
              "rw-------",
              java.nio.file.attribute.PosixFilePermissions.toString(
                  Files.getPosixFilePermissions(path)));
      if (Files.getFileStore(directory).supportsFileAttributeView("posix"))
        Files.createSymbolicLink(directory.resolve("audit-skip.ndjson"), files.getFirst());
    }
    Files.writeString(
        directory.resolve("audit-old.ndjson"),
        "bad\n{}\n{\"id\":\"b\",\"actor\":\"a\",\"action\":\"z\",\"resource\":\"book\",\"timestamp\":\"1970-01-01T00:00:01.000Z\"}\n");
    var node =
        new ProcessBuilder("node", "../reference/audit.mjs", directory.toString())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var page = new Query(null, null, null, null, null, null, 2, 1);
    assertEquals(4, api.query(Query.ALL).total());
    for (var q :
        List.of(
            Query.ALL,
            page,
            new Query("java", "create", "book", "1", null, null, null, null),
            new Query(null, null, "missing", null, null, null, null, null),
            new Query(
                null,
                null,
                null,
                null,
                Instant.ofEpochMilli(1),
                Instant.ofEpochMilli(1000),
                null,
                null))) out.add(api.query(q));
    for (var format : Format.values()) out.add(new String(api.auditExport(page, format), UTF_8));
    assertEquals(expected, mapper.valueToTree(out));
  }
}
