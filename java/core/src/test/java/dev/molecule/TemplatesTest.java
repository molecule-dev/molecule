package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.EmailTemplates.*;
import dev.molecule.Emails.Address;
import java.util.*;
import org.junit.jupiter.api.Test;

class TemplatesTest {
  private static Template custom(String key) {
    return new Template(
        key,
        "s",
        "{{ x }} {{missing}}",
        "t",
        "{{x}} {{y}}",
        "h",
        "<p>{{x}}</p><a href=\"{{x}}\" title=\"{{x}}\">{{x}}</a><img src={{x}}><script>{{x}}</script><style>{{x}}</style><a href=\"/p/{{x}}\"></a>",
        List.of("x", "y"));
  }

  @Test
  void publishedTemplates() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/templates.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    mapper.setSerializationInclusion(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL);
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var registry = new BondRegistry();
    var api = new EmailTemplates(registry);
    var rows = new ArrayList<Object>();
    rows.add(api.templateKeys());
    rows.add(api.defaultTemplates());
    rows.add(api.listTemplates().stream().map(Template::key).toList());
    var sample =
        Map.of(
            "userName",
            "Hi <script>& \"World\"",
            "appName",
            "App {{paid}}",
            "amount",
            23.5,
            "planName",
            "O'Brien",
            "manageUrl",
            "https://example.test/a?b=1&c=2",
            "period",
            "month");
    for (var template : api.listTemplates()) {
      rows.add(api.renderTemplate(template, Map.of(), null));
      rows.add(api.renderTemplate(template, sample, null));
    }
    var custom = custom("custom");
    api.registerTemplate(custom);
    api.registerTemplates(List.of(custom("subscription.started"), custom("two")));
    rows.add(api.listTemplates().stream().map(Template::key).toList());
    rows.add(api.getTemplate("custom").orElseThrow() == custom);
    for (Object value :
        new Object[] {
          "Hello world=`",
          "java\nscript:bad",
          "mailto:hello@test.example",
          "tel:123",
          "data:text/plain,bad",
          "<>&\"\\'",
          "{{y}}",
          null,
          42,
          false,
          Map.of("a", 1)
        }) {
      var vars = new LinkedHashMap<String, Object>();
      vars.put("x", value);
      vars.put("y", "next");
      rows.add(api.renderTemplate(custom, vars, null));
    }
    new Emails(registry)
        .setTransport(
            message -> {
              var sent =
                  mapper.<com.fasterxml.jackson.databind.node.ObjectNode>valueToTree(message);
              assertTrue(sent.required("attachments").isEmpty());
              sent.remove("attachments");
              rows.add(sent);
              return new Emails.Result(List.of("x"), List.of(), "sent", null);
            });
    var envelope =
        new Envelope(
            new Address(null, "from"),
            List.of(new Address(null, "to")),
            List.of(new Address(null, "cc")),
            List.of(new Address(null, "bcc")),
            new Address(null, "reply"));
    rows.add(api.sendTemplate("custom", envelope, Map.of("x", "ok"), null).messageId());
    rows.add(
        assertThrows(
                IllegalArgumentException.class,
                () -> api.sendTemplate("missing", envelope, null, null))
            .getMessage());
    api.clearRegistry();
    rows.add(api.listTemplates().stream().map(Template::key).toList());
    rows.add(api.getTemplate("custom").orElse(null));
    var actual = mapper.<JsonNode>valueToTree(rows);
    assertEquals(expected.size(), actual.size());
    for (int i = 0; i < actual.size(); i++)
      assertEquals(expected.get(i), actual.get(i), "template comparison " + i);
  }
}
