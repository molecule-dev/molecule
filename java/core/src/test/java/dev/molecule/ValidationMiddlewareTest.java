package dev.molecule;

import static dev.molecule.ValidationMiddleware.*;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ValidationMiddlewareTest {
  @Test
  void publishedSchemas() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/validation-middleware.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var ref = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var helpers =
        new ArrayList<Object>(
            List.of(
                success(null),
                success("done"),
                error("bad", null),
                error("bad", List.of()),
                error("bad", List.of(new Field("x", "no")))));
    for (int total : List.of(0, 1, 20, 21, 55))
      for (int page : List.of(1, 2, 3)) helpers.add(paginated(List.of("a"), total, page, 20));
    assertEquals(ref.required("helpers"), mapper.readTree(mapper.writeValueAsBytes(helpers)));
    var api = new ValidationMiddleware();
    assertEquals(168, ref.required("rows").size());
    for (var row : ref.required("rows")) {
      String part = row.required("part").asText();
      var values = new HashMap<String, Object>();
      values.put(part, mapper.convertValue(row.required("value"), Object.class));
      var req = new MiddlewareTest.Request("POST", "/", "/", values);
      var result = new LinkedHashMap<String, Object>();
      var res =
          new Response() {
            public void json(int status, Object body) {
              result.put("status", status);
              result.put("body", body);
            }

            public int statusCode() {
              return (int) result.get("status");
            }

            public void onFinish(Runnable callback) {
              fail();
            }
          };
      var options =
          row.required("custom").asBoolean()
              ? new Options(422, issues -> Map.of("issues", issues))
              : null;
      var middleware =
          switch (part) {
            case "body" -> api.validateBody(paginationSchema, options);
            case "params" -> api.validateParams(idParamSchema, options);
            case "query" -> api.validateQuery(searchQuerySchema, options);
            default -> throw new AssertionError(part);
          };
      middleware.handle(
          req,
          res,
          e -> {
            assertNull(e);
            result.put("next", values.get(part));
          });
      assertEquals(
          row.required("response"),
          mapper.readTree(mapper.writeValueAsBytes(result)),
          row.toString());
    }
  }
}
