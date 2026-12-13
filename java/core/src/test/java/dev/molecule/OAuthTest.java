package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.OAuth.*;
import java.util.*;
import org.junit.jupiter.api.*;

class OAuthTest {
  static ObjectMapper mapper = new ObjectMapper();
  static JsonNode data;

  @BeforeAll
  static void load() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/oauth.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    data = mapper.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
  }

  @Test
  void publishedInterfaces() throws Exception {
    var shapes = data.get("shapes");
    assertEquals(5, shapes.size());
    var names =
        Map.of(
            String.class,
            "string",
            Boolean.class,
            "boolean",
            Map.class,
            "Record<string, unknown>",
            Method.class,
            "'S256' | 'plain'",
            Verifier.class,
            "OAuthVerifier",
            AuthorizeUrlBuilder.class,
            "OAuthAuthorizeUrlBuilder");
    var optional =
        Set.of(
            "name",
            "bio",
            "avatar",
            "email",
            "emailVerified",
            "redirectUri",
            "codeChallenge",
            "codeChallengeMethod",
            "getAuthorizeUrl");
    for (var type : List.of(UserProps.class, AuthorizeUrlParams.class, ProviderConfig.class)) {
      var fields =
          Arrays.stream(type.getRecordComponents())
              .map(
                  field ->
                      List.of(
                          field.getName(),
                          names.get(field.getType()),
                          optional.contains(field.getName())))
              .toList();
      assertEquals(
          shapes.get("OAuth" + type.getSimpleName()), mapper.<JsonNode>valueToTree(fields));
    }
    assertEquals(
        shapes.get("OAuthVerifier"),
        mapper.<JsonNode>valueToTree(
            List.of(
                List.of(
                    List.of("code", "string", false),
                    List.of("codeVerifier", "string", true),
                    List.of("redirectUri", "string", true)),
                "Promise<OAuthUserProps | null>")));
    assertEquals(
        shapes.get("OAuthAuthorizeUrlBuilder"),
        mapper.<JsonNode>valueToTree(
            List.of(
                List.of(List.of("params", "OAuthAuthorizeUrlParams", false)), "string | null")));
    var registry = new BondRegistry();
    var oauth = new OAuth(registry);
    var user = new UserProps("u@demo", null, null, null, null, null, "demo", "id", Map.of());
    var config =
        new ProviderConfig(
            "demo",
            (code, verifier, redirect) ->
                "fixture".equals(code) ? Optional.of(user) : Optional.empty(),
            p -> Optional.of(p.state()));
    oauth.register(config);
    var resolved = new OAuth(registry).provider("demo").orElseThrow();
    assertEquals(
        "state",
        resolved
            .getAuthorizeUrl()
            .getAuthorizeUrl(new AuthorizeUrlParams(null, "state", null, null))
            .orElseThrow());
    assertEquals(user, resolved.verify().verify("fixture", null, null).orElseThrow());
    assertTrue(resolved.verify().verify("invalid", null, null).isEmpty());
  }

  @Test
  void authorizationRequests() throws Exception {
    assertEquals(110, data.get("rows").size());
    for (var row : data.get("rows")) {
      var server = OAuthAuthorization.Server.valueOf(row.get("name").asText());
      var builder =
          new OAuthAuthorization(
              server, mapper.convertValue(row.get("config"), new TypeReference<>() {}));
      var params = mapper.treeToValue(row.get("params"), AuthorizeUrlParams.class);
      String result = null, error = null;
      try {
        result = builder.getAuthorizeUrl(params).orElse(null);
      } catch (IllegalArgumentException ex) {
        error = ex.getMessage();
      }
      assertEquals(row.get("error").asText(null), error, row.toString());
      assertEquals(row.get("url").asText(null), result, row.toString());
    }
  }
}
