package dev.molecule;

import static dev.molecule.JsonTranscripts.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.AgentTranscript.*;
import java.util.*;
import java.util.function.*;

public final class SessionTranscripts {
  private SessionTranscripts() {}

  public record Adapter(
      String format,
      String label,
      Predicate<String> accepts,
      Function<String, Session> parser,
      String expected)
      implements Reader {
    public boolean detect(Input in) {
      return accepts.test(in.text());
    }

    public Session read(Input in) {
      if (!detect(in)) {
        String file =
            in.fileName() == null || in.fileName().isEmpty() ? "" : " (" + in.fileName() + ")";
        throw new IllegalArgumentException(
            "Not a " + label + " transcript" + file + ": " + expected);
      }
      return parser.apply(in.text());
    }
  }

  static List<JsonNode> records(String text) {
    return text.lines()
        .filter(line -> !line.isBlank())
        .map(JsonTranscripts::parse)
        .filter(Objects::nonNull)
        .toList();
  }

  static JsonNode first(String text) {
    int nl = text.indexOf('\n');
    return parse(nl < 0 ? text : text.substring(0, nl));
  }

  public static final Reader PI =
      new Adapter(
          "pi",
          "Pi",
          text -> {
            var h = first(text);
            if (h == null
                || !h.path("type").asText().equals("session")
                || !h.path("id").isTextual()
                || !h.path("cwd").isTextual()) return false;
            var version = h.path("version");
            return version.isMissingNode()
                || version.isNumber() && version.asDouble() >= 1 && version.asDouble() <= 3;
          },
          SessionTranscripts::pi,
          "expected a Pi session .jsonl whose first line is {\"type\":\"session\",…}.");

  static String prose(JsonNode content) {
    if (content.isTextual()) return content.textValue().strip();
    var out = new StringJoiner("\n\n");
    for (var b : content)
      if (b.path("type").asText().equals("text")
          && b.path("text").isTextual()
          && !b.get("text").textValue().isBlank()) out.add(b.get("text").textValue().strip());
    return out.toString();
  }

  static void piWrite(JsonNode call, List<FileWrite> files) {
    var args = call.path("arguments");
    String path = args.path("path").textValue();
    if (path == null || path.isEmpty()) return;
    String name = call.path("name").asText();
    if (name.equals("write") && args.path("content").isTextual())
      files.add(new FileWrite(path, Kind.create, args.get("content").textValue(), true));
    if (!name.equals("edit")) return;
    var edits = args.path("edits");
    if (edits.isTextual()) {
      edits = parse(edits.textValue());
      if (edits == null || edits.isMissingNode()) return;
    }
    List<JsonNode> list = new ArrayList<>();
    if (edits.isArray()) edits.forEach(list::add);
    else list.add(edits);
    if (args.path("oldText").isTextual()) list.add(args);
    for (var edit : list)
      if (edit.path("newText").isTextual())
        files.add(new FileWrite(path, Kind.edit, edit.get("newText").textValue(), true));
  }

  private static Session pi(String text) {
    var header = first(text);
    var records =
        records(text.substring(text.indexOf('\n') < 0 ? text.length() : text.indexOf('\n') + 1));
    var done = new HashSet<String>();
    var byId = new HashMap<String, JsonNode>();
    String last = null;
    for (var row : records) {
      if (row.path("type").asText().equals("tool_execution_end")
          && row.path("isError").isBoolean()
          && !row.get("isError").booleanValue()) done.add(row.path("toolCallId").textValue());
      if (row.path("id").isTextual()) {
        last = row.get("id").textValue();
        byId.put(last, row);
      }
    }
    var messages = new ArrayList<JsonNode>();
    boolean tree = last != null;
    if (tree) {
      while (last != null && byId.containsKey(last)) {
        var row = byId.remove(last);
        if (row.path("type").asText().equals("message") && row.hasNonNull("message"))
          messages.add(row);
        last = row.path("parentId").textValue();
        if ("".equals(last)) break;
      }
      Collections.reverse(messages);
    } else
      for (var row : records)
        if (row.path("type").asText().equals("message_end") && row.hasNonNull("message"))
          messages.add(row);
    for (var row : messages) {
      var m = row.get("message");
      if (m.path("role").asText().equals("toolResult") && !m.path("isError").asBoolean())
        done.add(m.path("toolCallId").textValue());
    }
    var turns = new ArrayList<Turn>();
    for (var row : messages) {
      var m = row.get("message");
      String time = tree ? row.path("timestamp").textValue() : iso(m.path("timestamp"));
      var content = m.path("content");
      String body = prose(content);
      if (m.path("role").asText().equals("user") && !body.isEmpty())
        turns.add(new Turn(Role.user, body, time, null, List.of()));
      if (m.path("role").asText().equals("assistant")) {
        var files = new ArrayList<FileWrite>();
        if (content.isArray())
          for (var call : content)
            if (call.path("type").asText().equals("toolCall")
                && done.contains(call.path("id").textValue())) piWrite(call, files);
        assistant(turns, body, time, m.path("model").textValue(), files);
      }
    }
    prune(turns);
    return new Session(
        "pi", "Pi", null, unique(turns), header.path("timestamp").textValue(), turns);
  }

  static void prune(List<Turn> turns) {
    turns.removeIf(t -> t.role() == Role.assistant && t.text().isEmpty() && t.files().isEmpty());
  }

  public static final Reader CLINE =
      new Adapter(
          "cline",
          "Cline / Roo Code",
          text -> {
            var nodes = parse(text);
            if (nodes == null || !nodes.isArray()) return false;
            boolean marker = false;
            for (var n : nodes) {
              if (!n.path("ts").isNumber()
                  || !Set.of("say", "ask").contains(n.path("type").asText())) return false;
              marker |= Set.of("task", "text", "user_feedback").contains(n.path("say").asText());
            }
            return marker;
          },
          SessionTranscripts::cline,
          "expected a task's ui_messages.json.");

  public record Replacement(String text, boolean create) {}

  public static List<Replacement> replacementsOf(String diff) {
    var result = new ArrayList<Replacement>();
    if (diff.lines().noneMatch(s -> s.strip().matches("(?:-{7,}|<{7}) SEARCH"))) {
      if (diff.lines().anyMatch(s -> s.startsWith("*** Begin Patch")))
        for (var file : writesOfPatch(diff))
          result.add(new Replacement(file.text(), file.kind() == Kind.create));
      return result;
    }
    int mode = 0;
    boolean create = true;
    var replacement = new ArrayList<String>();
    for (String raw : diff.lines().toList()) {
      String s = raw.strip();
      if (s.matches("(?:-{7,}|<{7}) SEARCH")) {
        mode = 1;
        create = true;
        replacement.clear();
      } else if (mode == 1 && s.equals("=======")) mode = 2;
      else if (mode == 2 && s.matches("(?:\\+{7,}|>{7}) REPLACE")) {
        result.add(new Replacement(String.join("\n", replacement), create));
        mode = 0;
      } else if (mode == 1 && !s.matches(":start_line:\\d+|-------") && !s.isEmpty())
        create = false;
      else if (mode == 2) replacement.add(raw);
    }
    return result;
  }

  private static List<FileWrite> writes(String text) {
    var tool = parse(text);
    if (tool == null) return List.of();
    String path = tool.path("path").textValue();
    String name = tool.path("tool").asText();
    String content = tool.path("content").textValue();
    if (path == null
        || path.isEmpty()
        || !Set.of("newFileCreated", "editedExistingFile", "appliedDiff").contains(name))
      return List.of();
    if (!name.equals("newFileCreated") || content == null) {
      var reps = replacementsOf(tool.path("diff").asText(""));
      if (!reps.isEmpty())
        return reps.stream()
            .map(
                rep ->
                    new FileWrite(path, rep.create() ? Kind.create : Kind.edit, rep.text(), true))
            .toList();
    }
    return List.of(
        content == null
            ? new FileWrite(path, Kind.edit, "", false)
            : new FileWrite(path, Kind.create, content, true));
  }

  private static Session cline(String text) {
    var nodes = parse(text);
    boolean cline = false;
    for (var node : nodes) if (node.path("say").asText().equals("task")) cline = true;
    boolean saw = false;
    var turns = new ArrayList<Turn>();
    var seen = new HashSet<List<String>>();
    for (var m : nodes) {
      if (m.path("partial").asBoolean()) continue;
      String say = m.path("say").asText(),
          ask = m.path("ask").asText(),
          type = m.path("type").asText(),
          body = m.path("text").asText(""),
          time = iso(m.path("ts"));
      boolean user = false;
      var files = new ArrayList<FileWrite>();
      if (type.equals("say") && say.equals("task")) {
        saw = true;
        user = true;
      } else if (type.equals("say") && say.equals("text")) {
        if (!cline && !saw) {
          user = true;
          saw = true;
        }
      } else if (type.equals("say") && say.equals("user_feedback")) user = true;
      else if (!say.equals("completion_result") && !ask.equals("completion_result")) {
        if (type.equals("ask") && Set.of("followup", "plan_mode_respond").contains(ask)) {
          var value = parse(body);
          if (value != null)
            body = value.path("question").asText(value.path("response").asText(body));
        } else if (say.equals("tool") || ask.equals("tool")) {
          var changes = writes(body);
          if (changes.isEmpty()) continue;
          for (var f : changes)
            if (seen.add(List.of(f.path(), f.kind().name(), f.text()))) files.add(f);
          body = "";
        } else continue;
      }
      body = body.strip();
      if (user) {
        if (!body.isEmpty()) turns.add(new Turn(Role.user, body, time, null, List.of()));
      } else {
        if (!turns.isEmpty()
            && turns.getLast().role() == Role.assistant
            && turns.getLast().text().endsWith(body)) body = "";
        assistant(turns, body, time, null, files);
      }
    }
    prune(turns);
    return new Session(
        "cline", cline ? "Cline" : "Roo Code", null, null, iso(nodes.get(0).get("ts")), turns);
  }
}
