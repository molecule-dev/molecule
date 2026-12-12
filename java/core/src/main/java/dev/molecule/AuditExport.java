package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Audit.*;
import java.io.*;
import java.util.*;
import java.util.stream.Collectors;

final class AuditExport {
  private AuditExport() {}

  private static final ObjectMapper JSON = new ObjectMapper();

  private static String escape(String text) {
    if (text == null) return "";
    if (text.contains("\"") || text.contains(",") || text.contains("\r") || text.contains("\n"))
      return "\"" + text.replace("\"", "\"\"") + "\"";
    return text;
  }

  static byte[] encode(List<Event> rows, Format format, boolean database) throws IOException {
    if (format == Format.json && database) {
      var events = JSON.createArrayNode();
      for (var row : rows) {
        var node =
            events
                .addObject()
                .put("id", row.id())
                .put("actor", row.actor())
                .put("action", row.action())
                .put("resource", row.resource())
                .put("timestamp", row.timestamp());
        if (row.resourceId() != null) node.put("resourceId", row.resourceId());
        if (row.details() != null) node.set("details", JSON.valueToTree(row.details()));
        if (row.ip() != null) node.put("ip", row.ip());
        if (row.userAgent() != null) node.put("userAgent", row.userAgent());
      }
      return JsonOutput.pretty(events, "").getBytes(UTF_8);
    }
    if (format == Format.json) return JsonOutput.pretty(JSON.valueToTree(rows), "").getBytes(UTF_8);
    var lines =
        new StringJoiner("\n")
            .add("id,actor,action,resource,resourceId,details,ip,userAgent,timestamp");
    for (var row : rows)
      lines.add(
          Arrays.asList(
                  row.id(),
                  row.actor(),
                  row.action(),
                  row.resource(),
                  row.resourceId(),
                  row.details() == null ? null : JSON.writeValueAsString(row.details()),
                  row.ip(),
                  row.userAgent(),
                  row.timestamp())
              .stream()
              .map(AuditExport::escape)
              .collect(Collectors.joining(",")));
    return lines.toString().getBytes(UTF_8);
  }
}
