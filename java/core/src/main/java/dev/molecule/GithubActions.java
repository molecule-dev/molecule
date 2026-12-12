package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import java.util.*;
import java.util.regex.*;
import java.util.stream.Collectors;

/**
 * GitHub Actions workflow factories. Treat configuration keys and release settings as trusted build
 * inputs.
 */
public final class GithubActions {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final JsonNode TEMPLATES = load();

  private static JsonNode load() {
    try (var in = GithubActions.class.getResourceAsStream("workflows.json")) {
      return JSON.readTree(in);
    } catch (java.io.IOException e) {
      throw new ExceptionInInitializerError(e);
    }
  }

  private static ObjectNode copy(String name) {
    if (!(TEMPLATES.get(name) instanceof ObjectNode item))
      throw new IllegalArgumentException("Unknown workflow or step: " + name);
    return item.deepCopy();
  }

  public ObjectNode workflow(String name) {
    return copy(name);
  }

  public ObjectNode step(String name) {
    return copy("step." + name);
  }

  public ObjectNode checkout(int depth) {
    var v = step("checkout");
    v.putObject("with").put("fetch-depth", depth);
    return v;
  }

  public ObjectNode setupNode(String version, String registry) {
    var v = step("setupNode");
    var opts = v.withObject("/with");
    opts.put("node-version", version);
    if (registry != null && !registry.isEmpty()) opts.put("registry-url", registry);
    return v;
  }

  public ObjectNode setupJava(String version, String distribution) {
    var v = step("setupJava");
    v.withObject("/with").put("java-version", version).put("distribution", distribution);
    return v;
  }

  public ObjectNode setupRuby(String version, boolean cache) {
    var v = step("setupRuby");
    v.withObject("/with").put("ruby-version", version).put("bundler-cache", cache);
    return v;
  }

  public ObjectNode projectCi(boolean database, boolean e2e) {
    return copy(
        database ? (e2e ? "projectBoth" : "projectDatabase") : (e2e ? "projectE2e" : "projectCi"));
  }

  public ObjectNode ciMatrix(List<String> versions) {
    var v = copy("ciMatrix");
    var a = v.withArray("/jobs/test/strategy/matrix/node-version");
    a.removeAll();
    versions.forEach(a::add);
    return v;
  }

  public ObjectNode stageUp(String driver) {
    if (driver == null || driver.isEmpty()) return step("stageUp");
    var v = copy("stageDriver");
    v.withObject("/env").put("MOLECULE_STAGE_DRIVER", driver);
    return v;
  }

  public ObjectNode stagingDeploy(String driver, List<String> excludes) {
    var v = copy("stagingDeploy");
    if (excludes != null) excludes.forEach(x -> v.withArray("/on/push/branches").add("!" + x));
    var steps = v.withArray("/jobs/deploy/steps");
    for (int i = 0; i < steps.size(); i++)
      if (steps.get(i).equals(step("stageUp"))) steps.set(i, stageUp(driver));
    return v;
  }

  public record MobileRelease(
      String appDir,
      List<String> platforms,
      String nodeVersion,
      String javaVersion,
      String rubyVersion,
      String macosRunner,
      String androidTrack,
      String tagPattern) {}

  public ObjectNode mobileRelease(MobileRelease opts) {
    var vars =
        Map.of(
            "appDir",
            Objects.requireNonNullElse(opts.appDir(), "app"),
            "nodeVersion",
            Objects.requireNonNullElse(opts.nodeVersion(), "22"),
            "javaVersion",
            Objects.requireNonNullElse(opts.javaVersion(), "21"),
            "rubyVersion",
            Objects.requireNonNullElse(opts.rubyVersion(), "3.3"),
            "macosRunner",
            Objects.requireNonNullElse(opts.macosRunner(), "macos-15"),
            "androidTrack",
            Objects.requireNonNullElse(opts.androidTrack(), "internal"),
            "tagPattern",
            Objects.requireNonNullElse(opts.tagPattern(), "mobile-v*"));
    var v = copy(".".equals(opts.appDir()) ? "rootMobile" : "mobile");
    if (opts.platforms() != null) v.withObject("/jobs").retain(opts.platforms());
    expand(v, vars);
    return v;
  }

  private static final Pattern SLOT = Pattern.compile("@@([a-zA-Z]+)@@");

  private static JsonNode expand(JsonNode value, Map<String, String> vars) {
    if (value.isTextual())
      return TextNode.valueOf(
          SLOT.matcher(value.textValue())
              .replaceAll(m -> Matcher.quoteReplacement(vars.get(m.group(1)))));
    if (value instanceof ObjectNode obj)
      for (var field : obj.properties()) field.setValue(expand(field.getValue(), vars));
    if (value instanceof ArrayNode arr)
      for (int i = 0; i < arr.size(); i++) arr.set(i, expand(arr.get(i), vars));
    return value;
  }

  private static final Pattern NUM =
      Pattern.compile(
          "[-+]?(?:[0-9][0-9_]*(?:\\.[0-9_]*)?|\\.[0-9_]+)(?:[eE][-+]?[0-9]+)?|[-+]?0[xXoObB][0-9a-fA-F_]+|[-+]?\\.(?:inf|Inf|INF)|\\.(?:nan|NaN|NAN)");
  private static final Pattern ESCAPE =
      Pattern.compile("^[ \\t]|[ \\t](\\n|\\z)|\\n{2,}\\z|[\\x00-\\x08\\x0B-\\x1F\\x7F]");

  private static boolean quote(String v) {
    return v.isEmpty()
        || !v.strip().equals(v)
        || v.chars().anyMatch(c -> ":#'\"".indexOf(c) >= 0)
        || "$[]{},&*!|>%@`".indexOf(v.charAt(0)) >= 0
        || v.matches("[-?]( .*|)")
        || Set.of("true", "false", "null", "yes", "no", "on", "off", "~")
            .contains(v.toLowerCase(Locale.ROOT))
        || NUM.matcher(v).matches();
  }

  private static String scalar(String v, String spaces, boolean flow) {
    if (v.contains("\n")) {
      if (ESCAPE.matcher(v).find()) return TextNode.valueOf(v).toString();
      boolean end = v.endsWith("\n");
      return (end ? "|\n" : "|-\n")
          + Arrays.stream((end ? v.substring(0, v.length() - 1) : v).split("\n", -1))
              .map(line -> line.isEmpty() ? "" : spaces + line)
              .collect(Collectors.joining("\n"));
    }
    return quote(v) || (flow && v.chars().anyMatch(c -> "[]{},".indexOf(c) >= 0))
        ? "'" + v.replace("'", "''") + "'"
        : v;
  }

  private static String yaml(JsonNode v, int indent) {
    var spaces = "  ".repeat(indent);
    if (v.isTextual()) return scalar(v.textValue(), spaces, false);
    if (v.isNumber()) return v.decimalValue().stripTrailingZeros().toPlainString();
    if (v.isValueNode()) return v.toString();
    if (v.isEmpty()) return v.isArray() ? "[]" : "{}";
    var lines = new StringJoiner("\n");
    if (v.isArray()) {
      boolean simple = v.size() <= 3;
      for (var item : v)
        if (!item.isValueNode() || item.isNull() || item.asText().contains("\n")) simple = false;
      if (simple) {
        var items = new StringJoiner(", ", "[", "]");
        for (var item : v)
          items.add(item.isTextual() ? scalar(item.textValue(), "", true) : yaml(item, 0));
        return items.toString();
      }
      for (var item : v) {
        String text = yaml(item, indent + 1);
        if (item.isObject()) text = text.stripLeading();
        lines.add(spaces + "- " + text);
      }
    } else
      for (var field : v.properties()) {
        String key = field.getKey();
        if (key.contains("-") || key.contains(" ")) key = "'" + key + "'";
        var child = field.getValue();
        String text = yaml(child, indent + 1);
        boolean block =
            child.isObject() && !child.isEmpty() || child.isArray() && !text.startsWith("[");
        lines.add(spaces + key + ":" + (block ? "\n" : " ") + text);
      }
    return lines.toString();
  }

  public String toYAML(JsonNode config) {
    return yaml(config, 0);
  }

  public String generateWorkflow(JsonNode config) {
    return "# Generated by @molecule/api-ci-github-actions\n# Do not edit manually - regenerate with generateWorkflow() from @molecule/api-ci-github-actions\n\n"
        + toYAML(config);
  }

  public String workflowPath(String name) {
    return ".github/workflows/" + name + ".yml";
  }
}
