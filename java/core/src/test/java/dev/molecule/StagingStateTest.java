package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.nio.file.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class StagingStateTest {
  @TempDir Path temp;
  private final ObjectMapper json = new ObjectMapper();

  private JsonNode run(Path dir, String mode) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/stage.mjs", dir.toString(), mode)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    return data;
  }

  @Test
  void stateExchange() throws Exception {
    var sut = new StagingState();
    var dir = temp.resolve("java");
    var node = temp.resolve("node");
    var data = run(node, "write");
    assertEquals(data.get("file").asText(), sut.statePath(node).toString());
    assertEquals(data.get("state"), json.valueToTree(sut.loadState(node)));
    assertEquals(data.get("empty"), json.valueToTree(sut.loadState(dir)));
    assertEquals(16, data.get("rows").size());
    for (var row : data.get("rows")) {
      var env = json.treeToValue(row.get("record"), StagingState.Environment.class);
      sut.addEnvironment(dir, env);
      assertEquals(row.get("saved").asText(), Files.readString(sut.statePath(dir)));
      assertEquals(row.get("list"), json.valueToTree(sut.listEnvironments(dir)));
      assertEquals(env, sut.getEnvironment(dir, env.slug()).orElseThrow());
      assertEquals(20, row.get("check").size());
      for (var c : row.get("check")) {
        int start = c.at("/range/start").asInt(), end = c.at("/range/end").asInt();
        if (c.has("error"))
          assertEquals(
              c.get("error").asText(),
              assertThrows(IllegalStateException.class, () -> sut.allocatePort(dir, start, end))
                  .getMessage());
        else assertEquals(c.get("result"), json.valueToTree(sut.allocatePort(dir, start, end)));
      }
    }
    sut.removeEnvironment(dir, "test-7");
    assertTrue(sut.getEnvironment(dir, "test-7").isEmpty());
    var result = run(dir, "read");
    assertEquals(data.get("state"), result.get("state"));
    assertEquals(result.get("list"), json.valueToTree(sut.listEnvironments(dir)));
    Files.writeString(sut.statePath(dir), "{");
    assertEquals(data.get("malformed"), json.valueToTree(sut.loadState(dir)));
  }
}
