package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class StackTest {
  @Test
  void publishedStacks() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/stack.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var framesMapper = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var rows = mapper.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    assertEquals(4, rows.size());
    for (var row : rows) {
      var o = row.required("options");
      var options =
          new StackFingerprint.Options(
              o.path("topFrames").asInt(5),
              o.path("includeType").asBoolean(true),
              o.path("includeMessage").asBoolean(false),
              List.of());
      var inputs = new ArrayList<StackFingerprint.Input>();
      assertEquals(11, row.required("cases").size());
      for (var c : row.required("cases")) {
        var input = mapper.treeToValue(c.required("input"), StackFingerprint.Input.class);
        inputs.add(input);
        var frames = StackFingerprint.parseStackFrames(input.stack());
        assertEquals(c.required("frames"), framesMapper.valueToTree(frames));
        assertEquals(
            c.required("normalized"),
            mapper.valueToTree(
                frames.stream().map(f -> StackFingerprint.normalizeFrame(f, options)).toList()));
        assertEquals(
            c.required("fingerprint").asText(), StackFingerprint.fingerprintError(input, options));
      }
      inputs.addAll(List.of(inputs.get(4), inputs.get(4), inputs.getFirst()));
      assertEquals(
          row.required("groups"),
          mapper.valueToTree(StackFingerprint.groupErrors(inputs, options)));
    }
  }
}
