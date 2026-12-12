package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.AgentTranscript.*;
import java.time.*;
import java.time.format.DateTimeFormatterBuilder;
import java.util.*;
import java.util.function.*;
import java.util.regex.*;

public final class JsonTranscripts {
  private JsonTranscripts() {}

  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

  static JsonNode parse(String text) {
    try {
      return JSON.readTree(text);
    } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
      return null;
    }
  }

  private record Adapter(
      String format,
      String label,
      Predicate<JsonNode> accepts,
      Function<JsonNode, Session> parse,
      String reason)
      implements Reader {
    public boolean detect(Input in) {
      var node = JsonTranscripts.parse(in.text());
      return node != null && accepts.test(node);
    }

    public Session read(Input in) {
      var node = JsonTranscripts.parse(in.text());
      if (node == null || !accepts.test(node)) {
        String name =
            in.fileName() == null || in.fileName().isEmpty() ? "" : " (" + in.fileName() + ")";
        throw new IllegalArgumentException(
            (format.equals("opencode") ? "Not an " : "Not a ")
                + label
                + " transcript"
                + name
                + ": "
                + reason);
      }
      return parse.apply(node);
    }
  }

  static String iso(JsonNode n) {
    return n.isNumber()
        ? new DateTimeFormatterBuilder()
            .appendInstant(3)
            .toFormatter()
            .format(Instant.ofEpochMilli(n.asLong()))
        : null;
  }

  static String unique(List<Turn> turns) {
    var models =
        turns.stream().map(Turn::model).filter(m -> m != null && !m.isEmpty()).distinct().toList();
    return models.size() == 1 ? models.getFirst() : null;
  }

  static void assistant(
      List<Turn> turns, String text, String timestamp, String model, List<FileWrite> files) {
    if (!turns.isEmpty() && turns.getLast().role() == Role.assistant) {
      var last = turns.removeLast();
      if (!last.text().isEmpty()) text = last.text() + (text.isEmpty() ? "" : "\n\n" + text);
      timestamp = last.timestamp();
      model = last.model();
      files.addAll(0, last.files());
    }
    turns.add(new Turn(Role.assistant, text, timestamp, model, files));
  }

  public static final Reader COPILOT =
      new Adapter(
          "copilot-chat",
          "GitHub Copilot Chat",
          node -> {
            if (!node.path("responderUsername").isTextual() || !node.path("requests").isArray())
              return false;
            for (var r : node.get("requests"))
              if (!(r.path("message").isTextual() || r.path("message").isContainerNode())
                  || r.hasNonNull("response") && !r.path("response").isArray()) return false;
            return true;
          },
          JsonTranscripts::copilot,
          "expected the chat.json VS Code's \"Export Chat…\" saves.");

  private static String path(JsonNode value) {
    while (value.hasNonNull("uri")) value = value.get("uri");
    return value.path("fsPath").asText(value.path("path").asText(""));
  }

  static Session copilot(JsonNode root) {
    var turns = new ArrayList<Turn>();
    for (var r : root.get("requests")) {
      if (r.path("hiddenFromTranscript").asBoolean()) continue;
      String time = iso(r.path("timestamp"));
      String message =
          (r.path("message").isTextual()
                  ? r.get("message").textValue()
                  : r.at("/message/text").asText(""))
              .strip();
      if (!message.isEmpty() && !r.path("isSystemInitiated").asBoolean())
        turns.add(new Turn(Role.user, message, time, null, List.of()));
      var text = new StringBuilder();
      var files = new ArrayList<FileWrite>();
      for (var part : r.path("response")) {
        String kind = part.path("kind").asText();
        if (!part.has("kind") && part.path("value").isTextual())
          text.append(part.get("value").asText());
        else if (kind.equals("inlineReference")) {
          String path = path(part.path("inlineReference"));
          String label = part.path("name").asText(path.substring(path.lastIndexOf('/') + 1));
          if (!label.isEmpty()) text.append('`').append(label).append('`');
        } else if (kind.equals("textEditGroup")) {
          String path = path(part.path("uri"));
          var inserted = new ArrayList<String>();
          if (part.path("edits").isArray())
            for (var group : part.get("edits"))
              if (group.isArray())
                for (var edit : group)
                  if (edit.path("text").isTextual() && !edit.get("text").textValue().isEmpty())
                    inserted.add(edit.get("text").textValue());
          if (!path.isEmpty() && !inserted.isEmpty())
            files.add(new FileWrite(path, Kind.edit, String.join("\n", inserted), true));
        }
      }
      String reply = text.toString().strip();
      if (!reply.isEmpty() || !files.isEmpty())
        assistant(turns, reply, time, r.path("modelId").textValue(), files);
    }
    String name = root.get("responderUsername").textValue();
    return new Session(
        "copilot-chat",
        name.toLowerCase(Locale.ROOT).contains("copilot")
            ? "GitHub Copilot Chat"
            : "VS Code Chat (" + name + ")",
        null,
        unique(turns),
        turns.isEmpty() ? null : turns.getFirst().timestamp(),
        turns);
  }

  public static final Reader OPENCODE =
      new Adapter(
          "opencode",
          "OpenCode",
          node -> {
            if (!node.at("/info/id").isTextual()
                || !node.at("/info/time/created").isNumber()
                || !node.path("messages").isArray()) return false;
            for (var m : node.get("messages"))
              if (!Set.of("user", "assistant").contains(m.at("/info/role").asText())
                  || !m.path("parts").isArray()) return false;
            return true;
          },
          JsonTranscripts::opencode,
          "expected the JSON `opencode export` prints.");
  private static final Pattern FILE = Pattern.compile("^\\*\\*\\* (Add|Update) File: (.+)$");

  public static List<FileWrite> writesOfPatch(String patch) {
    var writes = new ArrayList<FileWrite>();
    var content = new ArrayList<String>();
    String path = null;
    Kind kind = null;
    for (String line : patch.replace("\r\n", "\n").replace('\r', '\n').split("\n", -1)) {
      if (line.startsWith("*** ")) {
        if (path != null) writes.add(new FileWrite(path, kind, String.join("\n", content), true));
        content.clear();
        path = null;
        var match = FILE.matcher(line);
        if (match.matches()) {
          path = match.group(2).strip();
          kind = match.group(1).equals("Add") ? Kind.create : Kind.edit;
        }
      } else if (path != null && line.startsWith("+")) content.add(line.substring(1));
    }
    if (path != null) writes.add(new FileWrite(path, kind, String.join("\n", content), true));
    return writes;
  }

  private static Session opencode(JsonNode node) {
    var turns = new ArrayList<Turn>();
    for (var m : node.get("messages")) {
      var prose = new StringJoiner("\n\n");
      var files = new ArrayList<FileWrite>();
      for (var part : m.get("parts")) {
        String type = part.path("type").asText();
        if (type.equals("text")
            && part.path("text").isTextual()
            && !part.path("synthetic").asBoolean()
            && !part.path("ignored").asBoolean()) {
          String text = part.get("text").textValue().strip();
          if (!text.isEmpty()) prose.add(text);
        }
        if (type.equals("tool") && part.at("/state/status").asText().equals("completed")) {
          var input = part.at("/state/input");
          String path = input.path("filePath").textValue();
          String tool = part.path("tool").asText();
          if (tool.equals("apply_patch") && input.path("patchText").isTextual())
            files.addAll(writesOfPatch(input.get("patchText").textValue()));
          if (path == null || path.isEmpty()) continue;
          if (tool.equals("write") && input.path("content").isTextual())
            files.add(new FileWrite(path, Kind.create, input.get("content").textValue(), true));
          if (tool.equals("edit") && input.path("newString").isTextual())
            files.add(new FileWrite(path, Kind.edit, input.get("newString").textValue(), true));
        }
      }
      String timestamp = iso(m.at("/info/time/created"));
      if (m.at("/info/role").asText().equals("user")) {
        if (prose.length() > 0)
          turns.add(new Turn(Role.user, prose.toString(), timestamp, null, List.of()));
      } else
        assistant(turns, prose.toString(), timestamp, m.at("/info/modelID").textValue(), files);
    }
    turns.removeIf(t -> t.role() == Role.assistant && t.text().isEmpty() && t.files().isEmpty());
    return new Session(
        "opencode",
        "OpenCode",
        node.at("/info/version").textValue(),
        unique(turns),
        iso(node.at("/info/time/created")),
        turns);
  }
}
