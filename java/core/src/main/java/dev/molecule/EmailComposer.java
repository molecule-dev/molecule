package dev.molecule;

import static dev.molecule.AiStructured.*;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.Objects;

public final class EmailComposer {
  public record Reply(String from, String subject, String body) {}

  public record Options(
      String brief,
      String tone,
      String length,
      String audience,
      Reply inReplyTo,
      String senderName,
      String model) {}

  private final Ai ai;

  public EmailComposer(BondRegistry registry) {
    ai = new Ai(registry);
  }

  public JsonNode composeEmail(Options opts) throws IOException {
    var tone = Objects.requireNonNullElse(opts.tone(), "professional");
    var length = Objects.requireNonNullElse(opts.length(), "medium");
    var reply = opts.inReplyTo();
    String block =
        reply == null
            ? ""
            : "\nThis is a REPLY to the following message:\nFrom: "
                + Objects.requireNonNullElse(reply.from(), "(unknown)")
                + "\nSubject: "
                + Objects.requireNonNullElse(reply.subject(), "(no subject)")
                + "\n"
                + reply.body()
                + "\n";
    String prompt =
        PROMPTS
            .required("PROMPT_TEMPLATE")
            .asText()
            .replace("{{SENDER}}", Objects.requireNonNullElse(opts.senderName(), "the user"))
            .replace("{{BRIEF}}", opts.brief())
            .replace(
                "{{AUDIENCE}}",
                Objects.requireNonNullElse(opts.audience(), "a general professional audience"))
            .replace("{{TONE_LABEL}}", tone)
            .replace("{{TONE}}", PROMPTS.required("TONE_GUIDANCE").required(tone).asText())
            .replace("{{LENGTH_LABEL}}", length)
            .replace("{{LENGTH}}", PROMPTS.required("LENGTH_GUIDANCE").required(length).asText())
            .replace("{{REPLY_BLOCK}}", block);
    String raw = chat(ai.requireProvider(), prompt, opts.model(), 0.4, false);
    var result = parse(raw);
    return result != null
        ? result
        : JSON.createObjectNode()
            .put("subject", "(draft failed)")
            .put("body", raw)
            .put("reasoning", "malformed JSON");
  }
}
