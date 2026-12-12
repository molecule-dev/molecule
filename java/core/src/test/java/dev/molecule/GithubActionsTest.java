package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class GithubActionsTest {
  private List<String> strings(JsonNode n) {
    var result = new ArrayList<String>();
    n.forEach(v -> result.add(v.asText()));
    return result;
  }

  @Test
  void publishedWorkflows() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/github.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var rows = mapper.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertTrue(rows.size() > 100);
    var api = new GithubActions();
    for (var row : rows) {
      String name = row.get("name").asText();
      var o = row.get("options");
      JsonNode config =
          o.isNull()
              ? api.workflow(name)
              : switch (name) {
                case "projectCi" ->
                    api.projectCi(o.get("database").asBoolean(), o.get("e2e").asBoolean());
                case "stagingDeploy" ->
                    api.stagingDeploy(o.get("driver").asText(), strings(o.get("excludeBranches")));
                case "stageUp" -> api.stageUp(o.get("driver").asText());
                case "ciMatrix" -> api.ciMatrix(strings(o));
                case "mobileRelease" ->
                    api.mobileRelease(mapper.treeToValue(o, GithubActions.MobileRelease.class));
                case "checkout" -> api.checkout(o.get("depth").asInt());
                case "setupNode" -> api.setupNode("24", "https://registry.npmjs.org/");
                case "setupJava" -> api.setupJava("25", "zulu");
                case "setupRuby" -> api.setupRuby("3.4", false);
                case "scalar" -> row.get("value");
                default -> throw new AssertionError(name);
              };
      assertEquals(row.get("value"), config, name);
      assertEquals(row.get("yaml").asText(), api.toYAML(config), name);
      assertEquals(row.get("workflow").asText(), api.generateWorkflow(config), name);
      assertEquals(row.get("path").asText(), api.workflowPath(name));
    }
  }
}
