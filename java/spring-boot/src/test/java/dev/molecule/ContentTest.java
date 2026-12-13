package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Content.*;
import java.nio.file.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ContentTest {
  @TempDir Path temp;

  private static List<Object> describe(ValidationError e) {
    return Arrays.asList(
        e.getMessage(), e.code, e.path, e.reason, e.line, Content.isContentValidationError(e));
  }

  @Test
  void publishedContent() throws Exception {
    var dir = Files.createDirectory(temp.resolve("posts"));
    var invalid = Files.createDirectory(temp.resolve("posts-invalid"));
    Files.writeString(invalid.resolve("one.md"), "---\nslug: collision\n---");
    Files.writeString(invalid.resolve("two.md"), "---\nslug: collision\ndraft: true\n---");
    Files.writeString(
        dir.resolve("a.md"), "---\nslug: article\ntitle: First\ndate: 2020-03-01\n---\n\n# First");
    Files.writeString(dir.resolve("b.md"), "---\ndraft: true\npublished: 2021-08-03\n---\nDraft");
    Files.writeString(dir.resolve("c.MARKDOWN"), "Other");
    Files.writeString(dir.resolve("index.txt"), "Ignored");
    Files.writeString(
        Files.createDirectory(dir.resolve("sub")).resolve("recent.md"),
        "---\ndate: 2025-03-29\n---");
    var node =
        new ProcessBuilder("node", "../reference/content.mjs", dir.toString())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var ref = json.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var registry = new BondRegistry();
    var api = new Content(registry);
    var out = new ArrayList<Object>();
    out.add(api.hasProvider());
    out.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    assertThrows(IllegalStateException.class, registry::validateBonds);
    var provider = new MarkdownContent();
    api.setProvider(provider);
    registry.validateBonds();
    out.add(api.hasProvider());
    out.add(api.getProvider() == provider);
    out.add(provider.name());
    for (var value :
        Arrays.asList(
            null,
            Map.of(),
            Map.of("code", "CONTENT_VALIDATION", "path", 1),
            Map.of("code", "CONTENT_VALIDATION", "path", "")))
      out.add(Content.isContentValidationError(value));
    assertEquals(24, ref.required("rows").size());
    for (var row : ref.required("rows")) {
      var input = json.treeToValue(row.required("input"), Source.class);
      var options =
          new ReadOptions(
              false, row.required("requireTitle").asBoolean() ? List.of("title") : List.of());
      Object actual;
      try {
        var split = MarkdownContent.splitFrontMatter(input.source(), input.path());
        assertEquals(row.required("split"), json.valueToTree(split));
        actual = api.parseContent(input, options);
      } catch (ValidationError e) {
        actual = describe(e);
      }
      assertEquals(row.required("expected"), json.valueToTree(actual), input.source());
    }
    for (var drafts : List.of(true, false))
      out.add(api.readContentDirectory(dir.toString(), new ReadOptions(drafts, null)));
    api.setProvider(
        new MarkdownContent(
            new MarkdownContent.Config(List.of(".MD"), false, true, "hide", "published")));
    out.add(api.readContentDirectory(dir.toString(), null));
    api.setProvider(provider);
    for (String path : List.of(invalid.toString(), dir + "/a.md", dir + "-missing"))
      out.add(
          describe(
              assertThrows(ValidationError.class, () -> api.readContentDirectory(path, null))));
    assertEquals(ref.required("out"), json.valueToTree(out));
  }
}
