package dev.molecule;

import static dev.molecule.JsonTranscripts.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.molecule.AgentTranscript.*;
import java.util.*;
import java.util.regex.*;

/** Local transcript decoding only. No model or external service is involved. */
public final class ClaudeTranscript {
  private ClaudeTranscript() {}

  private static final Pattern BANNER = Pattern.compile("(?m)^\\s*[▐▛█▜▝▘▀▄▌ ]*Claude Code v\\d");
  private static final Pattern INJECTED =
      Pattern.compile(
          "^\\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)>");
  private static final Pattern CALL = Pattern.compile("^([A-Z][A-Za-z]*)\\((.*)\\)\\s*$");
  private static final Pattern MORE = Pattern.compile("…\\s*\\+?\\d+ lines?|ctrl\\+o to expand");
  private static final Pattern LINE = Pattern.compile("^\\s{2,}(\\d+) ?(.*)$");
  public static final Reader CLAUDE =
      new SessionTranscripts.Adapter(
          "claude-code",
          "Claude Code",
          s ->
              jsonl(s)
                  || BANNER.matcher(s.substring(0, Math.min(600, s.length()))).find()
                  || s.lines().anyMatch(l -> l.matches("[❯>] \\S.*"))
                      && s.lines().anyMatch(l -> l.matches("[●⏺] \\S.*")),
          s -> jsonl(s) ? session(s) : export(s),
          "expected a session .jsonl or a /export text.");

  private static boolean jsonl(String text) {
    for (String line : text.lines().filter(l -> !l.isBlank()).limit(21).toList()) {
      if (!line.stripLeading().startsWith("{")) return false;
      var node = parse(line);
      if (node == null) return false;
      if (Set.of("user", "assistant").contains(node.path("type").asText())
          && node.hasNonNull("message")
          && (!node.path("sessionId").asText("").isEmpty()
              || !node.path("uuid").asText("").isEmpty())) return true;
    }
    return false;
  }

  private static void write(JsonNode block, List<FileWrite> files) {
    var input = block.path("input");
    String path =
        input.path("file_path").isTextual()
            ? input.get("file_path").asText()
            : input.path("path").textValue();
    if (path == null || path.isEmpty()) return;
    String name = block.path("name").asText();
    if (name.equals("Write") && input.path("content").isTextual())
      files.add(new FileWrite(path, Kind.create, input.get("content").textValue(), true));
    if (name.equals("Edit") && input.path("new_string").isTextual())
      files.add(new FileWrite(path, Kind.edit, input.get("new_string").textValue(), true));
    if (name.equals("MultiEdit") && input.path("edits").isArray())
      for (var e : input.get("edits"))
        if (e.path("new_string").isTextual())
          files.add(new FileWrite(path, Kind.edit, e.get("new_string").textValue(), true));
  }

  private static Session session(String text) {
    var turns = new ArrayList<Turn>();
    String start = null, version = null;
    var models = new LinkedHashSet<String>();
    for (var event : SessionTranscripts.records(text)) {
      String role = event.path("type").asText();
      if (!Set.of("user", "assistant").contains(role)
          || event.path("isMeta").asBoolean()
          || event.path("isSidechain").asBoolean()) continue;
      boolean user = role.equals("user");
      String time = event.path("timestamp").textValue();
      if (start == null) start = time;
      if (version == null) version = event.path("version").textValue();
      var content = event.at("/message/content");
      var files = new ArrayList<FileWrite>();
      var parts = new ArrayList<String>();
      for (var part : content.isArray() ? content : List.of(content)) {
        String body =
            content.isTextual()
                ? content.textValue()
                : part.path("type").asText().equals("text") ? part.path("text").textValue() : null;
        if (body != null) {
          if (user && !INJECTED.matcher(body).find()) parts.add(body);
          else if (!user && !body.isBlank()) parts.add(body.strip());
        }
        if (!user && part.path("type").asText().equals("tool_use")) write(part, files);
      }
      if (user) {
        if (!parts.isEmpty())
          turns.add(new Turn(Role.user, String.join("\n\n", parts).strip(), time, null, List.of()));
      } else {
        String model = event.at("/message/model").textValue();
        if (model != null && !model.isEmpty() && !model.startsWith("<")) models.add(model);
        else model = null;
        assistant(turns, String.join("\n\n", parts), time, model, files);
        var last = turns.getLast();
        if (last.model() == null && model != null)
          turns.set(
              turns.size() - 1,
              new Turn(Role.assistant, last.text(), last.timestamp(), model, last.files()));
      }
    }
    SessionTranscripts.prune(turns);
    return new Session(
        "claude-code",
        "Claude Code",
        version,
        models.size() == 1 ? models.getFirst() : null,
        start,
        turns);
  }

  private static String unwrap(List<String> lines) {
    var out = new ArrayList<String>();
    var para = new ArrayList<String>();
    boolean list = false;
    for (String raw : lines) {
      String line = raw.stripTrailing();
      boolean item = line.matches("(?:[-*•]|\\d+\\.) .*");
      if (list && !line.isEmpty() && Character.isWhitespace(line.charAt(0))) {
        para.set(para.size() - 1, para.getLast() + " " + line.strip());
        continue;
      }
      if ((line.isEmpty() || list != item) && !para.isEmpty()) {
        out.add(String.join(list ? "\n" : " ", para));
        para.clear();
      }
      list = item;
      if (!line.isEmpty()) para.add(line.strip());
    }
    if (!para.isEmpty()) out.add(String.join(list ? "\n" : " ", para));
    return String.join("\n\n", out);
  }

  private static FileWrite writeFrom(Matcher call, List<String> lines) {
    String name = call.group(1);
    if (!Set.of("Write", "Update", "Edit", "MultiEdit").contains(name)) return null;
    Kind kind = name.equals("Write") ? Kind.create : Kind.edit;
    var out = new ArrayList<String>();
    boolean complete = true, keep = false;
    for (String raw : lines) {
      if (MORE.matcher(raw).find()) {
        complete = false;
        continue;
      }
      if (raw.stripLeading().startsWith("⎿")) continue;
      var numbered = LINE.matcher(raw);
      if (numbered.matches()) {
        String body = numbered.group(2).stripTrailing();
        if (body.contains("No newline at end of file")
            || kind == Kind.edit && !body.startsWith("+")) {
          keep = false;
          continue;
        }
        out.add(kind == Kind.edit ? body.substring(1) : body);
        keep = true;
      } else if (keep && !raw.isBlank()) out.set(out.size() - 1, out.getLast() + raw.strip());
    }
    return new FileWrite(
        call.group(2).strip(), kind, String.join("\n", out), complete && !out.isEmpty());
  }

  private static Session export(String text) {
    var lines = text.lines().toList();
    String version = null, model = null;
    var match =
        Pattern.compile("Claude Code v([\\d.]+)")
            .matcher(String.join("\n", lines.subList(0, Math.min(8, lines.size()))));
    if (match.find()) version = match.group(1);
    for (var line : lines.stream().limit(6).toList()) {
      String clean = line.replaceFirst("^[\\s▐▛█▜▝▘▀▄▌▗▖]+", "");
      if (clean.contains(" · ") && !clean.contains("Claude Code v")) {
        model = clean.substring(0, clean.indexOf(" · ")).strip();
        break;
      }
    }
    var turns = new ArrayList<Turn>();
    int at = 0;
    while (at < lines.size()) {
      String line = lines.get(at++);
      if (line.isEmpty() || "❯>●⏺".indexOf(line.charAt(0)) < 0) continue;
      boolean user = "❯>".indexOf(line.charAt(0)) >= 0;
      String first = line.substring(1).replaceFirst("^ ", "");
      int start = at;
      while (at < lines.size() && !lines.get(at).matches("(?:[❯>●⏺]|✻ ).*")) at++;
      var body = lines.subList(start, at);
      var call = CALL.matcher(first);
      var files = new ArrayList<FileWrite>();
      String reply = "";
      if (!user && call.matches()) {
        var write = writeFrom(call, body);
        if (write != null) files.add(write);
      } else {
        var prose = new ArrayList<String>();
        prose.add(first);
        for (String s : body) {
          if (user && s.isBlank()) break;
          prose.add(s.replaceFirst("^  ", ""));
        }
        reply = unwrap(prose);
      }
      if (user)
        turns.add(new Turn(Role.user, reply.replace("\n\n", " ").strip(), null, null, List.of()));
      else assistant(turns, reply, null, model, files);
    }
    SessionTranscripts.prune(turns);
    return new Session("claude-code", "Claude Code", version, model, null, turns);
  }
}
