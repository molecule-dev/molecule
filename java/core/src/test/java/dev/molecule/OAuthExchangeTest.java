package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import dev.molecule.OAuthAuthorization.Server;
import java.io.IOException;
import java.util.*;
import org.junit.jupiter.api.Test;

class OAuthExchangeTest {
  @Test
  void publishedCodeExchanges() throws Exception {
    var mapper = new ObjectMapper();
    var reference =
        new ProcessBuilder("node", "../reference/oauth-verify.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var rows = mapper.readTree(reference.getInputStream());
    assertEquals(0, reference.waitFor());
    assertEquals(81, rows.size());
    var output = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    Set<Server> servers = new HashSet<>();
    for (var row : rows) {
      var registry = new BondRegistry();
      var oauth = new OAuth(registry);
      var http = new Http(registry);
      var server = Server.valueOf(row.get("server").asText());
      servers.add(server);
      var calls = row.get("calls").elements();
      http.setClient(
          (url, options) -> {
            var call = calls.next();
            assertEquals(call.get("url").asText(), url);
            assertEquals(call.get("options"), mapper.<JsonNode>valueToTree(options), server.name());
            return new Http.Response(
                200,
                "OK",
                Map.of(),
                mapper.convertValue(call.get("data"), Object.class),
                new Http.Request(url));
          });
      String prefix = "OAUTH_" + server.name().toUpperCase(Locale.ROOT) + "_";
      oauth.register(
          OAuthExchange.provider(
              server,
              Map.of(prefix + "CLIENT_ID", "fixture", prefix + "CLIENT_SECRET", "example"),
              http));
      var verifier = oauth.provider(server.name()).orElseThrow().verify();
      boolean missing = row.get("index").asInt() == 8;
      boolean failed = false;
      OAuth.UserProps props = null;
      try {
        props =
            verifier
                .verify(
                    "code +",
                    missing ? null : "test-proof",
                    missing ? null : "https://demo.test/return")
                .orElse(null);
      } catch (IOException failure) {
        failed = true;
        assertFalse(failure.getMessage().contains("example"));
        assertFalse(failure.getMessage().contains("code +"));
      }
      assertFalse(calls.hasNext(), server.name());
      assertEquals(row.get("failed").asBoolean(), failed, row.toString());
      assertEquals(row.get("result"), output.<JsonNode>valueToTree(props), server.name());
    }
    assertEquals(9, servers.size());
  }
}
