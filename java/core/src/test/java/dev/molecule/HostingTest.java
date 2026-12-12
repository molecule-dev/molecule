package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import org.junit.jupiter.api.Test;

class HostingTest {
  @Test
  void deploymentConstraints() throws Exception {
    var client =
        new ProcessBuilder("node", "../reference/hosting.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var cases = mapper.readTree(client.getInputStream());
    assertEquals(0, client.waitFor());
    assertEquals(103, cases.size());
    for (var row : cases) {
      var spec = mapper.treeToValue(row.get("spec"), ModelHosting.Spec.class);
      var caps = mapper.treeToValue(row.get("caps"), ModelHosting.Capabilities.class);
      assertEquals(
          row.get("validName").asBoolean(),
          ModelHosting.ENDPOINT_NAME_RE.matcher(spec.name()).matches());
      String error = "";
      try {
        ModelHosting.assertDeployable(spec, caps, "test");
      } catch (IllegalArgumentException ex) {
        error = ex.getMessage();
      }
      assertEquals(row.get("error").asText(), error);
    }
  }
}
