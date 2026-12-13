package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class CloudTranslationTest {
  @Test
  void publishedProviders() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/cloud-translation.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var rows = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(120, rows.size());
    for (var row : rows) {
      var vendor = row.get("vendor").asText();
      String id = vendor + row.get("i");
      var cfg = row.get("config");
      var config =
          new CloudTranslation.Config(
              MarkupTokens.Style.valueOf(vendor.toUpperCase(Locale.ROOT)),
              cfg.path("apiKey").textValue(),
              null,
              cfg.path("defaultFormality").textValue(),
              cfg.path("defaultModelType").textValue());
      var registry = new BondRegistry();
      var delays = new ArrayList<Long>();
      var api = new CloudTranslation(registry, config, delays::add);
      var calls = row.get("calls").iterator();
      new Http(registry)
          .setClient(
              (url, options) -> {
                var c = calls.next();
                assertEquals("manual", options.get("redirect"));
                assertEquals(c.get("url").asText(), url, id);
                assertEquals(c.get("method").asText(), options.get("method"), id);
                assertEquals(c.get("headers"), json.valueToTree(options.get("headers")), id);
                if (c.has("body"))
                  assertEquals(c.get("body"), json.readTree(options.get("body").toString()), id);
                else assertNull(options.get("body"));
                return new Http.Response(
                    c.get("status").asInt(),
                    "",
                    json.convertValue(
                        c.get("replyHeaders"),
                        new com.fasterxml.jackson.core.type.TypeReference<
                            Map<String, String>>() {}),
                    c.get("response"),
                    new Http.Request(url));
              });
      try {
        assertEquals(
            row.get("value"),
            json.valueToTree(
                api.translate(json.treeToValue(row.get("input"), Translation.Params.class))),
            id);
        assertEquals(
            row.get("languages"), json.valueToTree(api.getSupportedLanguages("target")), id);
        var usage = api.getUsage();
        assertEquals(row.get("count").asLong(), usage.characterCount(), id);
        assertEquals(
            row.get("limit").isNull() ? Double.POSITIVE_INFINITY : row.get("limit").doubleValue(),
            usage.characterLimit(),
            id);
        assertFalse(row.has("error"));
      } catch (CloudTranslation.Error e) {
        assertEquals(row.path("error").asText(), e.getMessage(), id);
        assertEquals(row.path("status").intValue(), e.status, id);
      }
      assertFalse(calls.hasNext(), id);
      assertEquals(row.get("delays"), json.readTree(json.writeValueAsBytes(delays)), id);
    }
  }
}
