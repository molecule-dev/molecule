package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class BrokerTranslationTest {
  @Test
  void hostedTranslations() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/broker-translation.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(96, data.get("rows").size());
    var http = new Http(new BondRegistry());
    var api =
        new BrokerTranslation(
            new Broker(http, "fixture", "http://127.0.0.1:1024/api/v1/services/", null));
    assertEquals(data.get("languages"), json.valueToTree(api.getSupportedLanguages("target")));
    for (var row : data.get("rows")) {
      var requests = new ArrayList<JsonNode>();
      http.setClient(
          (url, options) -> {
            var headers = (Map<?, ?>) options.get("headers");
            requests.add(
                json.valueToTree(
                    List.of(
                        url,
                        options.get("method"),
                        headers.get("authorization"),
                        headers.get("content-type"),
                        options.get("body"))));
            assertEquals("manual", options.get("redirect"));
            assertEquals(120000, options.get("timeout"));
            return new Http.Response(
                row.get("status").intValue(),
                "",
                Map.of(),
                row.required("response").textValue(),
                new Http.Request(url));
          });
      var current =
          row.has("request") ? api : new BrokerTranslation(new Broker(http, "", null, null));
      try {
        var result =
            current.translate(json.treeToValue(row.get("input"), Translation.Params.class));
        assertEquals(row.required("value"), json.valueToTree(result));
      } catch (Broker.Failure e) {
        assertEquals(row.required("error").asText(), e.getMessage());
        assertEquals(row.path("errorKey").textValue(), e.errorKey);
        if (row.has("code")) assertEquals(row.required("code").intValue(), e.status);
      }
      assertEquals(row.has("request") ? List.of(row.get("request")) : List.of(), requests);
      assertEquals(row.get("count").asLong(), api.getUsage().characterCount());
      assertEquals(Double.POSITIVE_INFINITY, api.getUsage().characterLimit());
    }
  }
}
