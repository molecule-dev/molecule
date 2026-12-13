package dev.molecule;

import java.util.*;
import java.util.regex.*;
import java.util.stream.Collectors;

public final class MarkupTokens {
  private MarkupTokens() {}

  private static final Pattern ENTITY =
      Pattern.compile("&(#\\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);", Pattern.CASE_INSENSITIVE);
  private static final Map<String, String> NAMES =
      Map.of("amp", "&", "lt", "<", "gt", ">", "quot", "\"", "apos", "'", "nbsp", "\u00a0");

  public static String escape(String text) {
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
  }

  public static String decode(String text) {
    return ENTITY
        .matcher(text)
        .replaceAll(
            m -> {
              String entry = m.group(1).toLowerCase(Locale.ROOT);
              if (!entry.startsWith("#")) return NAMES.get(entry);
              int cp =
                  entry.startsWith("#x")
                      ? Integer.parseInt(entry.substring(2), 16)
                      : Integer.parseInt(entry.substring(1));
              return Matcher.quoteReplacement(Character.toString(cp));
            });
  }

  public enum Style {
    GOOGLE("<span translate=\"no\">", "</span>"),
    DEEPL("<x>", "</x>");
    private final String open, close;
    private final Pattern pattern;

    Style(String open, String close) {
      this.open = open;
      this.close = close;
      pattern = Pattern.compile(Pattern.quote(open) + "(\\s*)(\\d+)(\\s*)" + Pattern.quote(close));
    }
  }

  public record Masked(String masked, List<String> originals) {}

  public static Masked mask(String text, List<String> protect, boolean markup, Style style) {
    var source = markup ? text : escape(text);
    String expr =
        protect.stream()
            .filter(s -> !s.isEmpty())
            .distinct()
            .map(s -> markup ? s : escape(s))
            .sorted(Comparator.comparingInt(String::length).reversed())
            .map(Pattern::quote)
            .collect(Collectors.joining("|"));
    if (expr.isEmpty()) return new Masked(source, List.of());
    var originals = new ArrayList<String>();
    String masked =
        Pattern.compile(expr)
            .matcher(source)
            .replaceAll(
                m -> {
                  originals.add(markup ? m.group() : decode(m.group()));
                  return style.open + (originals.size() - 1) + style.close;
                });
    return new Masked(masked, List.copyOf(originals));
  }

  public static String restore(String text, List<String> originals, boolean markup, Style style) {
    return style
        .pattern
        .matcher(markup ? text : decode(text))
        .replaceAll(
            m -> {
              int index;
              try {
                index = Integer.parseInt(m.group(2));
              } catch (NumberFormatException e) {
                return m.group();
              }
              if (index >= originals.size()) return m.group();
              return Matcher.quoteReplacement(m.group(1) + originals.get(index) + m.group(3));
            });
  }
}
