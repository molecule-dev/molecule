package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.AgentTranscript.*;
import java.util.*;
import java.util.function.*;
import java.util.regex.*;

public final class ChatTranscripts {
  private ChatTranscripts() {}

  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private static final Set<String> USER_NAMES = Set.of("user", "human", "you", "me");
  private static final String NAME =
      "(user|human|you|me|assistant|ai|bot|model|agent|claude|chatgpt|gpt|gemini|copilot|cursor)";
  private static final Pattern HEADER =
      Pattern.compile("^_Exported on .+ from Cursor(?: \\(([^)]+)\\))?_\\s*$");
  private static final Pattern SPEAKER = Pattern.compile("^\\*\\*(User|Cursor)\\*\\*\\s*$");
  private static final Pattern FENCE = Pattern.compile("^\\s*(`{3,}|~{3,})");
  private static final List<Pattern> STYLES =
      List.of(
          Pattern.compile("(?i)^#{1,4}\\s+" + NAME + "\\s*:?\\s*$"),
          Pattern.compile("(?i)^\\*\\*" + NAME + "(?::\\*\\*|\\*\\*:?)\\s*(.*)$"),
          Pattern.compile("(?i)^" + NAME + ":\\s*(.*)$"));
  private static final Pattern START =
      Pattern.compile(
          "^# aider chat started at (\\d{4}-\\d{2}-\\d{2}) (\\d{2}:\\d{2}:\\d{2})\\s*$");
  private static final Pattern HUMAN = Pattern.compile("^#### (.*?) {2}$"),
      TOOL = Pattern.compile("^>(?: (.*?))? {2}$"),
      MODEL = Pattern.compile("^(?:Main model|Model): (\\S+) with ");
  private static final Pattern CODE = Pattern.compile("^(`{3,})");

  private record Adapter(
      String format,
      String label,
      Predicate<String> accepts,
      Function<String, Session> parse,
      String reason)
      implements Reader {
    public boolean detect(Input in) {
      return accepts.test(in.text());
    }

    public Session read(Input in) {
      if (!detect(in)) {
        if (format.equals("molecule-ide")) throw new IllegalArgumentException(reason);
        String name =
            in.fileName() == null || in.fileName().isEmpty() ? "" : " (" + in.fileName() + ")";
        throw new IllegalArgumentException(
            (format.equals("aider") ? "Not an " : "Not a ")
                + label
                + (format.equals("markdown-chat") ? "" : " transcript")
                + name
                + ": "
                + reason);
      }
      return parse.apply(in.text());
    }
  }

  public static final Reader MARKDOWN =
      new Adapter(
          "markdown-chat",
          "Markdown chat",
          text -> style(lines(text)) != null,
          text -> chat(lines(text), false),
          "expected User and Assistant speaker markers (`## User`, `**User:**` or `User:`).");
  public static final Reader CURSOR =
      new Adapter(
          "cursor",
          "Cursor",
          text -> {
            var rows = lines(text).stream().filter(line -> !line.isBlank()).toList();
            return rows.size() > 2
                && rows.getFirst().startsWith("# ")
                && HEADER.matcher(rows.get(1)).matches()
                && rows.stream().anyMatch(s -> SPEAKER.matcher(s).matches());
          },
          text -> chat(lines(text), true),
          "expected a Cursor \"Export Chat\" Markdown file.");
  public static final Reader MOLECULE =
      new Adapter(
          "molecule-ide",
          "Molecule IDE",
          text -> conversation(text) != null,
          ChatTranscripts::readConversation,
          "Not a Molecule IDE conversation: expected { messages: [...] } with tool calls.");
  public static final Reader AIDER =
      new Adapter(
          "aider",
          "Aider",
          text -> lines(text).stream().anyMatch(s -> START.matcher(s).matches()),
          ChatTranscripts::aider,
          "expected a .aider.chat.history.md file.");

  private static List<String> lines(String text) {
    return Arrays.asList(text.replace("\r\n", "\n").replace('\r', '\n').split("\n", -1));
  }

  private static boolean[] fenced(List<String> rows) {
    boolean[] skip = new boolean[rows.size()];
    String open = null;
    for (int i = 0; i < rows.size(); i++) {
      var m = FENCE.matcher(rows.get(i));
      skip[i] = open != null;
      if (m.find()) {
        skip[i] = true;
        String f = m.group(1).substring(0, 1);
        if (open == null) open = f;
        else if (open.equals(f)) open = null;
      }
    }
    return skip;
  }

  private static Role role(String marker) {
    return USER_NAMES.contains(marker.toLowerCase(Locale.ROOT)) ? Role.user : Role.assistant;
  }

  private static Pattern style(List<String> rows) {
    boolean[] skip = fenced(rows);
    var roles = EnumSet.noneOf(Role.class);
    Pattern chosen = null;
    for (int i = 0; i < rows.size(); i++)
      if (!skip[i])
        for (var p : chosen == null ? STYLES : List.of(chosen)) {
          var m = p.matcher(rows.get(i));
          if (m.matches()) {
            chosen = p;
            roles.add(role(m.group(1)));
            break;
          }
        }
    return roles.size() == 2 ? chosen : null;
  }

  private static void close(List<Turn> turns, Role role, List<String> body, boolean cursor) {
    if (role == null) return;
    if (cursor) {
      while (!body.isEmpty() && body.getLast().isBlank()) body.removeLast();
      if (!body.isEmpty() && body.getLast().strip().equals("---")) body.removeLast();
    }
    String text = String.join("\n", body).strip();
    body.clear();
    if (text.isEmpty()) return;
    if (!turns.isEmpty() && turns.getLast().role() == role)
      text = turns.removeLast().text() + "\n\n" + text;
    turns.add(new Turn(role, text, null, null, List.of()));
  }

  private static Session chat(List<String> rows, boolean cursor) {
    var turns = new ArrayList<Turn>();
    String version = null;
    var pattern = cursor ? SPEAKER : style(rows);
    var skip = fenced(rows);
    var body = new ArrayList<String>();
    Role speaker = null;
    for (int i = 0; i < rows.size(); i++) {
      String line = rows.get(i);
      var header = HEADER.matcher(line);
      if (cursor && version == null && header.matches()) version = header.group(1);
      var m = pattern.matcher(line);
      if ((cursor || !skip[i]) && m.matches()) {
        close(turns, speaker, body, cursor);
        speaker = role(m.group(1));
        if (m.groupCount() > 1 && !m.group(2).isBlank()) body.add(m.group(2).strip());
      } else if (speaker != null) body.add(line);
    }
    close(turns, speaker, body, cursor);
    if (!cursor)
      turns.replaceAll(
          t ->
              new Turn(
                  t.role(),
                  t.text().replaceFirst("\\n+-{3,}\\s*$", "").strip(),
                  null,
                  null,
                  List.of()));
    Reader reader = cursor ? CURSOR : MARKDOWN;
    return new Session(reader.format(), reader.label(), version, null, null, turns);
  }

  private static JsonNode conversation(String text) {
    if (!text.stripLeading().startsWith("{") && !text.stripLeading().startsWith("[")) return null;
    try {
      JsonNode data = JSON.readTree(text);
      if (data.isArray()) data = JSON.createObjectNode().set("messages", data);
      var messages = data.path("messages");
      if (!messages.isArray() || messages.isEmpty()) return null;
      boolean detected = data.has("projectId") || data.has("aiContext");
      for (var m : messages) {
        if (!m.path("role").isTextual()) return null;
        detected |= m.path("blocks").isArray();
        if (m.path("toolCalls").isArray())
          for (var t : m.path("toolCalls"))
            detected |= !t.path("name").asText("").isEmpty() && t.hasNonNull("input");
      }
      return detected ? data : null;
    } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
      return null;
    }
  }

  private static Session readConversation(String text) {
    var data = conversation(text);
    var turns = new ArrayList<Turn>();
    var models = new LinkedHashSet<String>();
    for (var m : data.get("messages")) {
      String content = m.path("content").isTextual() ? m.get("content").textValue().strip() : "";
      String timestamp = m.path("timestamp").asText(null);
      String role = m.get("role").asText();
      if (role.equals("user")) {
        if (m.path("hidden").asBoolean()
            || content.isEmpty()
            || content.startsWith("[auto-continue]")
            || content.startsWith("[project-context]")) continue;
        turns.add(new Turn(Role.user, content, timestamp, null, List.of()));
      } else if (role.equals("assistant")) {
        String model = m.path("model").asText(null);
        if (model != null && !model.isEmpty()) models.add(model);
        List<FileWrite> files = new ArrayList<>();
        if (!turns.isEmpty() && turns.getLast().role() == Role.assistant) {
          var last = turns.removeLast();
          timestamp = last.timestamp();
          if (last.model() != null) model = last.model();
          files.addAll(last.files());
          if (!last.text().isEmpty())
            content = last.text() + (content.isEmpty() ? "" : "\n\n" + content);
        }
        for (var call : m.path("toolCalls")) {
          var in = call.path("input");
          String path = in.path("path").textValue();
          if (path == null || path.isEmpty()) continue;
          String name = call.path("name").asText();
          if (name.equals("write_file") && in.path("content").isTextual()) {
            String body = in.get("content").textValue();
            boolean elided = body.matches("\\[elided \\d+ chars; the file is on disk\\]");
            files.add(new FileWrite(path, Kind.create, elided ? "" : body, !elided));
          }
          if (name.equals("edit_file")) {
            var edits =
                in.path("replacements").isArray()
                    ? in.path("replacements")
                    : JSON.createArrayNode().add(in);
            for (var edit : edits)
              if (edit.path("new_string").isTextual())
                files.add(new FileWrite(path, Kind.edit, edit.get("new_string").textValue(), true));
          }
        }
        turns.add(new Turn(Role.assistant, content, timestamp, model, files));
      }
    }
    turns.removeIf(t -> t.role() == Role.assistant && t.text().isEmpty() && t.files().isEmpty());
    return new Session(
        "molecule-ide",
        "Molecule IDE",
        null,
        models.size() == 1 ? models.getFirst() : null,
        data.path("createdAt").asText(data.at("/messages/0/timestamp").asText(null)),
        turns);
  }

  public record EditBlock(String path, String search, String replace) {}

  public static List<EditBlock> editBlocksOf(String text) {
    var lines = lines(text);
    var blocks = new ArrayList<EditBlock>();
    for (int i = 0; i < lines.size(); i++) {
      if (!lines.get(i).strip().equals("<<<<<<< SEARCH")) continue;
      String path = "";
      for (int j = i - 1; j >= 0 && j >= i - 3; j--) {
        String l = lines.get(j).strip();
        if (l.isEmpty() || l.startsWith("```")) continue;
        path = l.replaceAll("^[*`#\\s]+|[*`:\\s]+$", "");
        break;
      }
      var search = new ArrayList<String>();
      var replace = new ArrayList<String>();
      int k = i + 1;
      while (k < lines.size() && !lines.get(k).strip().equals("======="))
        search.add(lines.get(k++));
      k++;
      while (k < lines.size() && !lines.get(k).strip().equals(">>>>>>> REPLACE"))
        replace.add(lines.get(k++));
      if (!path.isEmpty())
        blocks.add(new EditBlock(path, String.join("\n", search), String.join("\n", replace)));
      i = k;
    }
    return blocks;
  }

  private static void apply(Turn turn, String path) {
    var blocks = editBlocksOf(turn.text());
    boolean found = false;
    for (var b : blocks)
      if (b.path.equals(path) || b.path.endsWith("/" + path) || path.endsWith("/" + b.path)) {
        found = true;
        turn.files()
            .add(
                new FileWrite(path, b.search.isBlank() ? Kind.create : Kind.edit, b.replace, true));
      }
    if (found) return;
    var lines = lines(turn.text());
    for (int i = 0; i + 1 < lines.size(); i++) {
      var fence = CODE.matcher(lines.get(i + 1).strip());
      if (!lines.get(i).strip().equals(path) || !fence.find()) continue;
      int k = i + 2;
      while (k < lines.size() && !lines.get(k).strip().equals(fence.group(1))) k++;
      turn.files()
          .add(new FileWrite(path, Kind.create, String.join("\n", lines.subList(i + 2, k)), true));
      return;
    }
    turn.files().add(new FileWrite(path, Kind.edit, "", false));
  }

  private record Block(String type, List<String> lines) {}

  private static Session aider(String text) {
    var turns = new ArrayList<Turn>();
    String started = null;
    var models = new LinkedHashSet<String>();
    var blocks = new ArrayList<Block>();
    for (String line : lines(text)) {
      var start = START.matcher(line);
      if (start.matches()) {
        if (started == null) started = start.group(1) + "T" + start.group(2);
        blocks.add(new Block("segment", List.of()));
        continue;
      }
      if (started == null) continue;
      var user = HUMAN.matcher(line);
      var tool = TOOL.matcher(line);
      String type = user.matches() ? "user" : tool.matches() ? "tool" : "assistant";
      if (!blocks.getLast().type.equals(type)) blocks.add(new Block(type, new ArrayList<>()));
      blocks
          .getLast()
          .lines
          .add(
              type.equals("user")
                  ? user.group(1)
                  : type.equals("tool") ? Objects.toString(tool.group(1), "") : line);
    }
    String model = null;
    int assistant = -1;
    var applied = new ArrayList<String>();
    for (var b : blocks) {
      String content = String.join("\n", b.lines).strip();
      if (b.type.equals("tool")) {
        for (String line : b.lines) {
          var match = MODEL.matcher(line);
          if (match.find()) {
            model = match.group(1);
            models.add(model);
          }
          if (line.startsWith("Applied edit to ") && line.length() > 16 && assistant >= 0)
            applied.add(line.substring(16).strip());
        }
      } else if (b.type.equals("assistant")) {
        if (content.isEmpty()) continue;
        if (assistant < 0) {
          assistant = turns.size();
          turns.add(new Turn(Role.assistant, content, null, model, new ArrayList<>()));
        } else {
          var previous = turns.get(assistant);
          turns.set(
              assistant,
              new Turn(
                  Role.assistant,
                  previous.text() + "\n\n" + content,
                  null,
                  previous.model(),
                  previous.files()));
        }
      } else {
        if (b.type.equals("user")
            && (content.isEmpty() || content.equals("<blank>") || content.startsWith("/")))
          continue;
        if (assistant >= 0) for (String path : applied) apply(turns.get(assistant), path);
        applied.clear();
        assistant = -1;
        if (b.type.equals("user")) turns.add(new Turn(Role.user, content, null, null, List.of()));
      }
    }
    if (assistant >= 0) for (String path : applied) apply(turns.get(assistant), path);
    return new Session(
        "aider", "Aider", null, models.size() == 1 ? models.getFirst() : null, started, turns);
  }
}
