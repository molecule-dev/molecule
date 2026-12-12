package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.time.*;
import java.util.*;
import java.util.regex.*;

public final class EmailTemplates {
  public record Template(
      String key,
      String subjectKey,
      String defaultSubject,
      String textKey,
      String defaultText,
      String htmlKey,
      String defaultHtml,
      List<String> variables) {}

  public record Catalog(Map<String, String> keys, Map<String, Template> templates) {}

  public record Rendered(String subject, String text, String html) {}

  public record Envelope(
      Emails.Address from,
      List<Emails.Address> to,
      List<Emails.Address> cc,
      List<Emails.Address> bcc,
      Emails.Address replyTo) {}

  @FunctionalInterface
  public interface Translation {
    String translate(String key, String fallback, String locale);
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Pattern SLOT = Pattern.compile("\\{\\{\\s*(\\w+)\\s*}}");
  private static final Pattern MARKER = Pattern.compile("xMoleculeValue(\\d+)Endx");
  private static final Set<String> CODE =
      Set.of("script", "style", "xmp", "iframe", "noembed", "noframes", "plaintext");
  private static final Set<String> URL =
      Set.of(
          "href",
          "src",
          "action",
          "formaction",
          "poster",
          "background",
          "cite",
          "longdesc",
          "usemap",
          "data",
          "srcset",
          "ping",
          "xlink:href");
  private static final Pattern SCHEME = Pattern.compile("^([a-zA-Z][a-zA-Z0-9+.-]*):");
  private static final Pattern QUOTED =
      Pattern.compile("([^\\s\"'>/=]+)\\s*=\\s*([\"'])(?:(?!\\2)[\\s\\S])*+$");
  private static final Pattern BARE = Pattern.compile("([^\\s\"'>/=]+)\\s*=\\s*([^\\s>]*)$");
  private static final Pattern TAG = Pattern.compile("<\\s*(/?)\\s*([a-zA-Z][a-zA-Z0-9:-]*)");
  private static final Set<String> SCHEMES = Set.of("http", "https", "mailto", "tel");
  private final Catalog defaults;
  private final Map<String, Template> overrides = new LinkedHashMap<>();
  private final Translation translations;
  private final BondRegistry registry;

  public EmailTemplates(BondRegistry registry) throws IOException {
    this(registry, (key, fallback, locale) -> fallback);
  }

  public EmailTemplates(BondRegistry registry, Translation translation) throws IOException {
    this.registry = registry;
    this.translations = translation;
    try (var input = EmailTemplates.class.getResourceAsStream("email-templates.json")) {
      defaults = JSON.readValue(Objects.requireNonNull(input), Catalog.class);
    }
  }

  public Map<String, String> templateKeys() {
    return Collections.unmodifiableMap(defaults.keys());
  }

  public Map<String, Template> defaultTemplates() {
    return Collections.unmodifiableMap(defaults.templates());
  }

  public synchronized void registerTemplate(Template value) {
    overrides.put(value.key(), value);
  }

  public synchronized void registerTemplates(List<Template> values) {
    values.forEach(this::registerTemplate);
  }

  public synchronized void clearRegistry() {
    overrides.clear();
  }

  public synchronized Optional<Template> getTemplate(String key) {
    return Optional.ofNullable(overrides.getOrDefault(key, defaults.templates().get(key)));
  }

  public synchronized List<Template> listTemplates() {
    var all = new LinkedHashMap<>(overrides);
    defaults.templates().forEach(all::putIfAbsent);
    return List.copyOf(all.values());
  }

  private static String show(Object value) {
    if (value == null) return "";
    if (value instanceof String text) return text;
    if (value instanceof Date date) value = date.toInstant();
    if (value instanceof Instant instant)
      return java.time.format.DateTimeFormatter.ofPattern("M/d/uuuu")
          .withZone(ZoneId.systemDefault())
          .format(instant);
    try {
      return JSON.writeValueAsString(value);
    } catch (IOException invalid) {
      return String.valueOf(value);
    }
  }

  private static String escape(String text) {
    return text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&#39;");
  }

  private static int endOfTag(String before, int start) {
    char quote = 0;
    for (int i = start + 1; i < before.length(); i++) {
      char c = before.charAt(i);
      if (quote != 0) {
        if (c == quote) quote = 0;
      } else if (c == '"' || c == '\'') quote = c;
      else if (c == '>') return i;
    }
    return -1;
  }

  private static String html(String value, String before) {
    int open = before.lastIndexOf('<');
    if (open < 0 || endOfTag(before, open) >= 0) {
      var matcher = TAG.matcher(before);
      boolean inCode = false;
      while (matcher.find()) {
        if (endOfTag(before, matcher.start()) >= 0)
          inCode =
              matcher.group(1).isEmpty()
                  && CODE.contains(matcher.group(2).toLowerCase(Locale.ROOT));
      }
      return inCode ? "" : escape(value);
    }
    var tag = before.substring(open);
    var attr = QUOTED.matcher(tag);
    boolean quoted = attr.find();
    if (!quoted) {
      attr = BARE.matcher(tag);
      if (!attr.find()) return "";
    }
    boolean start = quoted ? attr.end(2) == tag.length() : attr.group(2).isEmpty();
    if (start && URL.contains(attr.group(1).toLowerCase(Locale.ROOT))) {
      var scheme = SCHEME.matcher(value.replaceAll("[\\x00-\\x20]", ""));
      if (scheme.find() && !SCHEMES.contains(scheme.group(1).toLowerCase(Locale.ROOT))) value = "#";
    }
    String escaped = escape(value);
    if (quoted) return escaped;
    var out = new StringBuilder();
    escaped
        .codePoints()
        .forEach(
            c -> {
              if (Character.isWhitespace(c) || Character.isSpaceChar(c) || c == 96 || c == '=')
                out.append("&#").append(c).append(';');
              else out.appendCodePoint(c);
            });
    return out.toString();
  }

  private String fill(
      String key, String fallback, Map<String, ?> variables, String locale, boolean markup) {
    var names = new ArrayList<>(variables.keySet());
    var values = new ArrayList<>(variables.values());
    String placed =
        SLOT.matcher(translations.translate(key, fallback, locale))
            .replaceAll(
                match -> {
                  int index = names.indexOf(match.group(1));
                  return index < 0 ? "" : "xMoleculeValue" + index + "Endx";
                });
    var markers = MARKER.matcher(placed);
    var result = new StringBuilder();
    while (markers.find()) {
      var index = Double.parseDouble(markers.group(1));
      var text = index < values.size() ? show(values.get((int) index)) : "";
      markers.appendReplacement(
          result,
          Matcher.quoteReplacement(
              markup ? html(text, placed.substring(0, markers.start())) : text));
    }
    return markers.appendTail(result).toString();
  }

  public Rendered renderTemplate(Template t, Map<String, ?> variables, String locale) {
    var vars = variables == null ? Map.<String, Object>of() : variables;
    return new Rendered(
        fill(t.subjectKey(), t.defaultSubject(), vars, locale, false),
        fill(t.textKey(), t.defaultText(), vars, locale, false),
        t.htmlKey() == null || t.htmlKey().isEmpty()
            ? null
            : fill(
                t.htmlKey(),
                Objects.requireNonNullElse(t.defaultHtml(), t.defaultText()),
                vars,
                locale,
                true));
  }

  public Emails.Result sendTemplate(
      String key, Envelope envelope, Map<String, ?> variables, String locale) throws IOException {
    var t =
        getTemplate(key)
            .orElseThrow(
                () ->
                    new IllegalArgumentException(
                        "sendTemplate: no template registered with key \"" + key + "\"."));
    var rendered = renderTemplate(t, variables, locale);
    return new Emails(registry)
        .sendMail(
            new Emails.Message(
                envelope.from(),
                envelope.to(),
                envelope.cc() == null ? List.of() : envelope.cc(),
                envelope.bcc() == null ? List.of() : envelope.bcc(),
                envelope.replyTo(),
                rendered.subject(),
                rendered.text(),
                rendered.html(),
                List.of(),
                t.subjectKey(),
                t.textKey(),
                t.htmlKey()));
  }
}
