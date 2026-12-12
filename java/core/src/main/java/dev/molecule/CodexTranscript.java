package dev.molecule;

import static dev.molecule.JsonTranscripts.*;

import dev.molecule.AgentTranscript.*;
import java.util.*;
import java.util.regex.*;

public final class CodexTranscript {
  private CodexTranscript() {}

  private static final Pattern ROLE = Pattern.compile("^## (User|Assistant|Activity)\\s*$");
  private static final Pattern PATH = Pattern.compile("^(Add|Update(?: \\{[^}]*})?): (.+)$");
  private static final Pattern PATCH =
      Pattern.compile("(?s)\\*\\*\\* Begin Patch.*?\\*\\*\\* End Patch");
  private static final Pattern INJECTED =
      Pattern.compile("(?is)^\\s*<([a-z_][a-z0-9_]*)\\b[^>]*>.*</\\1>\\s*$");
  public static final Reader CODEX =
      new SessionTranscripts.Adapter(
          "codex",
          "Codex CLI",
          text ->
              rollout(text)
                  || text.lines()
                          .filter(line -> !line.isBlank())
                          .findFirst()
                          .orElse("")
                          .stripTrailing()
                          .equals("# Codex conversation")
                      && text.lines().anyMatch(s -> s.matches("## (User|Assistant)\\s*")),
          text -> rollout(text) ? jsonl(text) : markdown(text),
          "expected a rollout .jsonl or a Markdown export.");

  private static boolean rollout(String text) {
    var first = text.lines().filter(l -> !l.isBlank()).findFirst().orElse("").strip();
    if (!first.startsWith("{")) return false;
    var node = parse(first);
    return node != null && node.path("type").asText().equals("session_meta");
  }

  public static List<String> findPatches(String input) {
    var found = new ArrayList<String>();
    int start = -1;
    for (int i = 0; i < input.length(); i++) {
      char c = input.charAt(i);
      if (start >= 0 && c == '\\') {
        i++;
        continue;
      }
      if (c != '"') continue;
      if (start < 0) {
        start = i;
        continue;
      }
      String value = input.substring(start, i + 1);
      start = -1;
      if (!value.contains("*** Begin Patch")) continue;
      var decoded = parse(value);
      if (decoded != null && decoded.isTextual())
        PATCH.matcher(decoded.textValue()).results().forEach(m -> found.add(m.group()));
    }
    if (found.isEmpty()) PATCH.matcher(input).results().forEach(m -> found.add(m.group()));
    return found;
  }

  public static List<FileWrite> writesOfPatch(String text) {
    return JsonTranscripts.writesOfPatch(
        text.replaceAll("(?m)^\\*\\*\\* Move to:.*$", "")
            .replaceAll("(?m)^\\*\\*\\*(?! )", "*** "));
  }

  private static Session jsonl(String text) {
    var turns = new ArrayList<Turn>();
    String version = null, started = null, model = null;
    var models = new LinkedHashSet<String>();
    for (var event : SessionTranscripts.records(text)) {
      var p = event.path("payload");
      String time = event.path("timestamp").textValue(), kind = event.path("type").asText();
      if (kind.equals("session_meta")) {
        version = p.path("cli_version").textValue();
        started = p.path("timestamp").asText(time);
      }
      if (kind.equals("turn_context") && !p.path("model").asText("").isEmpty()) {
        model = p.get("model").asText();
        models.add(model);
      }
      if (!kind.equals("response_item")) continue;
      String type = p.path("type").asText();
      if (type.equals("message")) {
        String role = p.path("role").asText();
        var parts = new ArrayList<String>();
        for (var item : p.path("content")) {
          String content = item.path("text").asText("");
          String key = item.path("type").asText();
          if (role.equals("user")
                  && key.equals("input_text")
                  && !content.isEmpty()
                  && !INJECTED.matcher(content).matches()
              || role.equals("assistant") && key.equals("output_text") && !content.isBlank())
            parts.add(content.strip());
        }
        if (parts.isEmpty()) continue;
        String value = String.join("\n\n", parts);
        if (role.equals("user")) turns.add(new Turn(Role.user, value, time, null, List.of()));
        else assistant(turns, value, time, model, new ArrayList<>());
      } else if (type.endsWith("call")) {
        var changes = new ArrayList<FileWrite>();
        for (String patch : findPatches(p.path("input").asText(p.path("arguments").asText(""))))
          changes.addAll(writesOfPatch(patch));
        if (!changes.isEmpty()) assistant(turns, "", time, model, changes);
      }
    }
    return new Session(
        "codex",
        "Codex CLI",
        version,
        models.size() == 1 ? models.getFirst() : null,
        started,
        turns);
  }

  private static List<FileWrite> activity(List<String> lines) {
    var files = new ArrayList<FileWrite>();
    var content = new ArrayList<String>();
    String path = null;
    Kind kind = null;
    for (int i = 0; i <= lines.size(); i++) {
      String line = i < lines.size() ? lines.get(i).replaceFirst("^ {4}", "") : "file changes: ";
      var match = PATH.matcher(line);
      if (match.matches() || line.matches("(Delete(?: \\{[^}]*})?: |file changes: ).*")) {
        if (path != null) {
          while (!content.isEmpty() && content.getLast().isBlank()) content.removeLast();
          files.add(new FileWrite(path, kind, String.join("\n", content), true));
        }
        path = null;
        content.clear();
        if (match.matches()) {
          path = match.group(2).strip();
          kind = match.group(1).equals("Add") ? Kind.create : Kind.edit;
        }
      } else if (path != null) {
        if (kind == Kind.create) content.add(line.stripTrailing());
        else if (line.startsWith("+") && !line.startsWith("+++"))
          content.add(line.substring(1).stripTrailing());
      }
    }
    return files;
  }

  private static Session markdown(String text) {
    var turns = new ArrayList<Turn>();
    String role = null;
    var body = new ArrayList<String>();
    boolean reset = false;
    var lines = new ArrayList<>(text.lines().toList());
    lines.add("## User");
    for (String line : lines) {
      var next = ROLE.matcher(line);
      if (!next.matches()) {
        if (role != null) body.add(line);
        continue;
      }
      if (role != null) {
        String value = String.join("\n", body).strip();
        if (role.equals("User")) {
          if (!value.isEmpty()) turns.add(new Turn(Role.user, value, null, null, List.of()));
          reset = true;
        } else {
          var files = role.equals("Activity") ? activity(body) : new ArrayList<FileWrite>();
          String reply = role.equals("Assistant") ? value : "";
          if (reset) turns.add(new Turn(Role.assistant, reply, null, null, files));
          else assistant(turns, reply, null, null, files);
          reset = false;
        }
      }
      body.clear();
      role = next.group(1);
    }
    SessionTranscripts.prune(turns);
    return new Session("codex", "Codex CLI", null, null, null, turns);
  }
}
