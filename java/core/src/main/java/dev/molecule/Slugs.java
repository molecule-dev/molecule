package dev.molecule;

import java.security.SecureRandom;
import java.text.Normalizer;
import java.util.*;
import java.util.function.Predicate;

public final class Slugs {
  private Slugs() {}

  private static final SecureRandom RANDOM = new SecureRandom();

  public record Options(
      String separator, int maxLength, int maxNumbered, boolean alwaysSuffix, String fallback) {
    public Options() {
      this("-", 80, 20, false, "item");
    }
  }

  @FunctionalInterface
  public interface Lookup {
    Optional<String> owner(String table, String column, String candidate);
  }

  public static String slugify(String text) {
    return slugify(text, new Options());
  }

  public static String slugify(String text, Options options) {
    String words =
        Normalizer.normalize(text, Normalizer.Form.NFKD)
            .replaceAll("\\p{M}+", "")
            .toLowerCase(Locale.ROOT)
            .replace("ß", "ss")
            .replace("æ", "ae")
            .replace("œ", "oe")
            .replace("ø", "o")
            .replace("đ", "d")
            .replace("ð", "d")
            .replace("þ", "th")
            .replace("ł", "l")
            .replace("ı", "i");
    var sep = options.separator;
    String slug =
        String.join(
            sep, Arrays.stream(words.split("[^a-z0-9]+")).filter(word -> !word.isEmpty()).toList());
    if (slug.length() > options.maxLength) {
      int limit =
          options.maxLength < 0
              ? Math.max(0, slug.length() + options.maxLength)
              : options.maxLength;
      String cut = slug.substring(0, limit);
      int boundary = cut.lastIndexOf(sep);
      slug =
          boundary >= options.maxLength / 2.0
              ? cut.substring(0, boundary < 0 ? Math.max(0, cut.length() - 1) : boundary)
              : cut;
    }
    if (sep.isEmpty()) return "";
    return slug.endsWith(sep) ? slug.substring(0, slug.length() - sep.length()) : slug;
  }

  private static String suffix(int count) {
    StringBuilder result = new StringBuilder();
    for (int i = 0; i < count; i++) result.append(Character.forDigit(RANDOM.nextInt(36), 36));
    return result.toString();
  }

  public static String uniqueSlug(String text, Predicate<String> taken, Options options) {
    var slug = slugify(text, options);
    var base =
        slug.isEmpty()
            ? (options.fallback == null || options.fallback.isEmpty() ? "item" : options.fallback)
            : slug;
    if (!options.alwaysSuffix) {
      if (!taken.test(base)) return base;
      for (int n = 2; n <= options.maxNumbered; n++) {
        var candidate = base + options.separator + n;
        if (!taken.test(candidate)) return candidate;
      }
    }
    for (int n = options.alwaysSuffix ? -5 : 0; n < 10; n++) {
      var candidate = base + options.separator + suffix(n < 0 ? 6 : 12);
      if (!taken.test(candidate)) return candidate;
    }
    throw new IllegalStateException(
        "No free slug for \"" + base + "\": every candidate was reported taken");
  }

  public static String uniqueSlugInTable(
      String table, String column, String text, Options options, String excludeId, Lookup lookup) {
    return uniqueSlug(
        text,
        candidate ->
            lookup.owner(table, column, candidate).filter(id -> !id.equals(excludeId)).isPresent(),
        options);
  }
}
