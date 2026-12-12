package dev.molecule;

import static dev.molecule.AiStructured.*;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.*;
import java.util.stream.Collectors;

public final class DocumentExtraction {
  public record Field(String name, String description, String type, boolean required) {}

  public record Options(
      String text, List<Field> fields, String context, String model, Double temperature) {}

  private final Ai ai;

  public DocumentExtraction(BondRegistry registry) {
    ai = new Ai(registry);
  }

  public JsonNode extractFields(Options opts) throws IOException {
    var fields =
        opts.fields().stream()
            .map(
                f ->
                    "- \""
                        + f.name()
                        + "\" ("
                        + f.type()
                        + ")"
                        + (f.required() ? " (REQUIRED)" : "")
                        + ": "
                        + f.description())
            .collect(Collectors.joining("\n"));
    String context =
        opts.context() == null || opts.context().isEmpty()
            ? ""
            : "Document context: " + opts.context() + "\n\n";
    String prompt =
        """
 You are extracting structured data from a document.

 %sExtract the following fields. Return null for fields you cannot find.

 Fields to extract:
 %s

 Respond with ONLY a JSON object in this shape:
 {
   "data": { "<field_name>": <value or null>, ... },
   "confidence": { "<field_name>": 0.0-1.0, ... },
   "reasoning": "..."
 }

 Document text:
 %s"""
            .formatted(context, fields, opts.text());
    var result =
        parse(
            chat(
                ai.requireProvider(),
                prompt,
                opts.model(),
                Objects.requireNonNullElse(opts.temperature(), 0d),
                false));
    if (result != null) return result;
    var fallback = JSON.createObjectNode();
    fallback.putObject("data");
    fallback.put("reasoning", "AI returned malformed JSON");
    return fallback;
  }

  public static List<String> missingRequiredFields(JsonNode result, List<Field> fields) {
    return fields.stream()
        .filter(Field::required)
        .map(Field::name)
        .filter(name -> !result.path("data").hasNonNull(name))
        .toList();
  }
}
