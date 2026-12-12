package dev.molecule;

import static dev.molecule.JsonTranscripts.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.molecule.AgentTranscript.*;
import java.util.*;

public final class GeminiTranscript {
  private GeminiTranscript() {}

  public static final Reader GEMINI =
      new SessionTranscripts.Adapter(
          "gemini-cli",
          "Gemini CLI",
          GeminiTranscript::detect,
          GeminiTranscript::read,
          "expected a session .jsonl/.json or a /chat save checkpoint.");

  private static boolean header(JsonNode node) {
    return node != null
        && node.path("sessionId").isTextual()
        && node.path("projectHash").isTextual();
  }

  private static JsonNode history(JsonNode node) {
    if (node == null) return null;
    var entries = node.isArray() ? node : node.path("history");
    if (!entries.isArray()) return null;
    boolean model = false;
    for (var item : entries) {
      String role = item.path("role").asText();
      if (!Set.of("user", "model").contains(role) || !item.path("parts").isArray()) return null;
      model |= role.equals("model");
    }
    return model ? entries : null;
  }

  private static boolean detect(String text) {
    var whole = parse(text);
    return whole != null
        ? header(whole) && whole.path("messages").isArray() || history(whole) != null
        : header(SessionTranscripts.first(text.strip()));
  }

  public static String partText(JsonNode content) {
    if (content.isTextual()) return content.textValue();
    if (content.isArray()) {
      var out = new StringBuilder();
      for (var part : content) out.append(partText(part));
      return out.toString();
    }
    return !content.path("thought").asBoolean() && content.path("text").isTextual()
        ? content.get("text").textValue()
        : "";
  }

  private static void write(JsonNode call, List<FileWrite> files) {
    var args = call.path("args");
    String path = args.path("file_path").textValue();
    if (path == null || path.isEmpty()) return;
    String name = call.path("name").asText();
    if (name.equals("write_file") && args.path("content").isTextual())
      files.add(new FileWrite(path, Kind.create, args.get("content").asText(), true));
    if (name.equals("replace") && args.path("new_string").isTextual())
      files.add(new FileWrite(path, Kind.edit, args.get("new_string").asText(), true));
  }

  private static Session read(String text) {
    JsonNode whole = parse(text);
    var history = history(whole);
    boolean checkpoint = history != null;
    String start = null;
    var messages = new ArrayList<JsonNode>();
    if (checkpoint) history.forEach(messages::add);
    else if (whole != null) {
      whole.path("messages").forEach(messages::add);
      start = whole.path("startTime").textValue();
    } else {
      var byId = new LinkedHashMap<String, JsonNode>();
      for (var event : SessionTranscripts.records(text)) {
        if (event.path("$rewindTo").isTextual()) {
          String id = event.get("$rewindTo").textValue();
          if (!byId.containsKey(id)) byId.clear();
          else while (byId.containsKey(id)) byId.pollLastEntry();
        } else if (event.path("id").isTextual()) byId.put(event.get("id").textValue(), event);
        else if (event.path("$set").isObject() || header(event)) {
          var meta = event.path("$set").isObject() ? event.get("$set") : event;
          if (meta.has("startTime")) start = meta.get("startTime").textValue();
          if (meta.path("messages").isArray()) {
            if (event.has("$set")) byId.clear();
            for (var item : meta.get("messages"))
              if (item.path("id").isTextual()) byId.put(item.get("id").textValue(), item);
          }
        }
      }
      messages.addAll(byId.values());
    }
    var turns = new ArrayList<Turn>();
    boolean skip = false;
    for (var m : messages) {
      String role = m.path(checkpoint ? "role" : "type").asText();
      var content =
          checkpoint
              ? m.get("parts")
              : m.hasNonNull("displayContent") ? m.get("displayContent") : m.path("content");
      String body = partText(content).strip();
      String timestamp = checkpoint ? null : m.path("timestamp").textValue();
      if (role.equals("user")) {
        skip =
            body.startsWith("/")
                || body.startsWith("?")
                || body.startsWith("<session_context>")
                || body.startsWith("<hook_context>");
        if (!skip && !body.isEmpty())
          turns.add(new Turn(Role.user, body, timestamp, null, List.of()));
      } else if (role.equals(checkpoint ? "model" : "gemini")) {
        var files = new ArrayList<FileWrite>();
        if (checkpoint) {
          boolean calls = false;
          for (var part : content)
            if (part.hasNonNull("functionCall")) {
              calls = true;
              write(part.get("functionCall"), files);
            }
          boolean omit = skip && !calls;
          skip = false;
          if (omit) continue;
        } else if (m.path("toolCalls").isArray())
          for (var call : m.get("toolCalls"))
            if (call.path("status").asText().equals("success")) write(call, files);
        String model = checkpoint ? null : m.path("model").textValue();
        assistant(turns, body, timestamp, model, files);
        var last = turns.getLast();
        if ((last.model() == null || last.model().isEmpty()) && model != null)
          turns.set(
              turns.size() - 1,
              new Turn(Role.assistant, last.text(), last.timestamp(), model, last.files()));
      }
    }
    return new Session("gemini-cli", "Gemini CLI", null, unique(turns), start, turns);
  }
}
