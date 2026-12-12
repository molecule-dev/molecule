package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.util.StringJoiner;

final class JsonOutput {
  private JsonOutput() {}

  private static final java.time.format.DateTimeFormatter ISO =
      new java.time.format.DateTimeFormatterBuilder().appendInstant(3).toFormatter();

  static String iso(java.time.Instant time) {
    return ISO.format(time);
  }

  private static final ObjectMapper JSON = new ObjectMapper();

  static String pretty(JsonNode node, String indent) throws IOException {
    if (!node.isContainerNode() || node.isEmpty()) return JSON.writeValueAsString(node);
    var next = indent + "  ";
    var parts =
        new StringJoiner(
            ",\n",
            (node.isArray() ? "[" : "{") + "\n",
            "\n" + indent + (node.isArray() ? "]" : "}"));
    if (node.isArray()) for (var value : node) parts.add(next + pretty(value, next));
    else
      for (var entry : node.properties())
        parts.add(
            next + JSON.writeValueAsString(entry.getKey()) + ": " + pretty(entry.getValue(), next));
    return parts.toString();
  }
}
