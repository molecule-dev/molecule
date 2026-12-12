package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.ibm.icu.text.LocaleDisplayNames;
import com.ibm.icu.util.ULocale;
import java.io.*;
import java.util.*;
import java.util.concurrent.atomic.*;
import java.util.regex.*;
import java.util.stream.*;

public final class LlmTranslation implements Translation {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final LocaleDisplayNames ENGLISH =
      LocaleDisplayNames.getInstance(
          ULocale.ENGLISH, LocaleDisplayNames.DialectHandling.DIALECT_NAMES);
  private static final JsonNode TABLES = load();
  private static final Pattern TOKEN = Pattern.compile("⟦(\\d+)⟧");

  private static JsonNode load() {
    try (var stream = LlmTranslation.class.getResourceAsStream("llm-translation.json")) {
      return JSON.readTree(Objects.requireNonNull(stream));
    } catch (IOException e) {
      throw new ExceptionInInitializerError(e);
    }
  }

  public record Config(
      Ai.Provider ai, String model, Double temperature, Integer batchSize, String instructions) {}

  private final Ai ai;
  private final Config config;
  private final AtomicLong characters = new AtomicLong();

  public LlmTranslation(BondRegistry registry) {
    this(registry, new Config(null, null, null, null, null));
  }

  public LlmTranslation(BondRegistry registry, Config config) {
    this.ai = new Ai(registry);
    this.config = config;
  }

  @Override
  public String name() {
    return "llm";
  }

  private static boolean present(String text) {
    return text != null && !text.isEmpty();
  }

  public static String languageName(String code) {
    try {
      var locale = new ULocale.Builder().setLanguageTag(code).build();
      if (locale.getLanguage().isEmpty()) return code;
      String name = ENGLISH.localeDisplayName(locale);
      return name.equals(locale.toString()) ? code : name;
    } catch (com.ibm.icu.util.IllformedLocaleException e) {
      return code;
    }
  }

  @Override
  public List<Language> getSupportedLanguages(String type) {
    return languageList("languages");
  }

  static List<Language> languageList(String table) {
    return TABLES
        .required(table)
        .valueStream()
        .map(n -> new Language(n.textValue(), languageName(n.textValue()), null))
        .toList();
  }

  @Override
  public Usage getUsage() {
    return new Usage(characters.get(), Double.POSITIVE_INFINITY);
  }

  public static String systemPrompt(
      String target, String source, String context, String instructions) {
    String from = present(source) ? languageName(source) : "the source language (detect it)";
    var lines = new StringJoiner("\n");
    lines.add(
        TABLES
            .required("template")
            .textValue()
            .replace("{0}", from)
            .replace("{1}", languageName(target))
            .replace("{2}", target));
    TABLES.required("lines").forEach(n -> lines.add(n.textValue()));
    if (present(context)) lines.add("Context about these texts: " + context);
    if (present(instructions)) lines.add(instructions);
    return lines.toString();
  }

  public record Masked(String masked, List<String> originals) {}

  public static Masked maskText(String text, List<String> protect) {
    String pattern =
        protect.stream()
            .filter(s -> !s.isEmpty())
            .distinct()
            .sorted(Comparator.comparingInt(String::length).reversed())
            .map(Pattern::quote)
            .collect(Collectors.joining("|"));
    if (pattern.isEmpty()) return new Masked(text, List.of());
    var found = new ArrayList<String>();
    String masked =
        Pattern.compile(pattern)
            .matcher(text)
            .replaceAll(
                m -> {
                  found.add(m.group());
                  return "⟦" + (found.size() - 1) + "⟧";
                });
    return new Masked(masked, List.copyOf(found));
  }

  private static int index(MatchResult m) {
    try {
      return Integer.parseInt(m.group(1));
    } catch (NumberFormatException e) {
      return -1;
    }
  }

  public static boolean tokensIntact(String translated, List<String> originals) {
    var seen = new BitSet();
    var m = TOKEN.matcher(translated);
    while (m.find()) {
      int i = index(m);
      if (i < 0 || i >= originals.size() || seen.get(i)) return false;
      seen.set(i);
    }
    return seen.cardinality() == originals.size();
  }

  public static String unmaskText(String translated, List<String> originals) {
    return TOKEN
        .matcher(translated)
        .replaceAll(
            m -> {
              int i = index(m);
              return Matcher.quoteReplacement(
                  i >= 0 && i < originals.size() ? originals.get(i) : m.group());
            });
  }

  public static List<String> parseTranslations(String answer, int expected) {
    int start = answer.indexOf('{'), end = answer.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      var values =
          JSON.reader()
              .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
              .readTree(answer.substring(start, end + 1))
              .path("translations");
      if (!values.isArray()
          || values.size() != expected
          || !values.valueStream().allMatch(JsonNode::isTextual)) return null;
      return values.valueStream().map(JsonNode::textValue).toList();
    } catch (IOException ex) {
      return null;
    }
  }

  @Override
  public Result translate(Params input) throws IOException {
    var masked = input.text().stream().map(t -> maskText(t, input.protect())).toList();
    String[] out = new String[masked.size()];
    int batch = Math.max(1, Objects.requireNonNullElse(config.batchSize(), 40));
    for (int i = 0; i < masked.size(); i += batch)
      translateIndices(
          IntStream.range(i, i + Math.min(batch, masked.size() - i)).boxed().toList(),
          masked,
          out,
          input);
    characters.addAndGet(input.text().stream().mapToLong(String::length).sum());
    return new Result(
        Arrays.stream(out)
            .map(t -> new Text(t, Objects.toString(input.sourceLang(), "")))
            .toList());
  }

  private void translateIndices(
      List<Integer> indices, List<Masked> masked, String[] out, Params input) throws IOException {
    if (indices.isEmpty()) return;
    var strings = indices.stream().map(i -> masked.get(i).masked()).toList();
    var answer = ask(strings, input);
    var failed = new ArrayList<Integer>();
    for (int k = 0; k < indices.size(); k++) {
      int index = indices.get(k);
      var originals = masked.get(index).originals();
      if (answer != null) out[index] = unmaskText(answer.get(k), originals);
      if (answer == null || !tokensIntact(answer.get(k), originals)) failed.add(index);
    }
    if (failed.isEmpty()) return;
    if (indices.size() == 1) {
      int index = indices.getFirst();
      var retry = ask(strings, input);
      if (retry != null) out[index] = unmaskText(retry.getFirst(), masked.get(index).originals());
      if (out[index] == null) out[index] = strings.getFirst();
      return;
    }
    int half = (failed.size() + 1) / 2;
    translateIndices(failed.subList(0, half), masked, out, input);
    translateIndices(failed.subList(half, failed.size()), masked, out, input);
  }

  private List<String> ask(List<String> strings, Params input) throws IOException {
    var model = config.ai() != null ? config.ai() : ai.requireProvider();
    var request =
        new Ai.Chat(
            List.of(new Ai.Message("user", JSON.writeValueAsString(Map.of("strings", strings)))),
            systemPrompt(
                input.targetLang(), input.sourceLang(), input.context(), config.instructions()),
            config.model(),
            Math.max(1024, strings.stream().mapToInt(String::length).sum() * 4),
            config.temperature());
    var text = new StringBuilder();
    for (var event : model.chat(request)) {
      if (event instanceof Ai.Text t) text.append(t.content());
      if (event instanceof Ai.Error error)
        throw new IOException("Translation model error: " + error.message());
    }
    return parseTranslations(text.toString(), strings.size());
  }
}
