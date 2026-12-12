package dev.molecule;

import java.time.*;
import java.util.Date;

public final class RankScore {
  private RankScore() {}

  public record Item(double ups, double downs, double createdAt) {
    public Item(double ups, double downs, Object date) {
      this(ups, downs, toEpochMs(date));
    }
  }

  public record Context(double now, double gravity) {
    public Context(Object now) {
      this(toEpochMs(now));
    }

    public Context(Object now, double gravity) {
      this(toEpochMs(now), gravity);
    }

    public Context(double now) {
      this(now, 1.8);
    }
  }

  public static double toEpochMs(Object value) {
    if (value instanceof Number number && Double.isFinite(number.doubleValue()))
      return number.doubleValue();
    if (value instanceof Date date) return date.getTime();
    if (value instanceof Instant instant) return instant.toEpochMilli();
    if (value instanceof String text) {
      try {
        var iso = text.strip();
        if (iso.matches("[0-9]{4}")) iso += "-01-01";
        if (iso.matches("[0-9]{4}-[0-9]{2}")) iso += "-01";
        if (iso.length() == 10)
          return LocalDate.parse(iso).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli();
        if (iso.contains(","))
          return ZonedDateTime.parse(iso, java.time.format.DateTimeFormatter.RFC_1123_DATE_TIME)
              .toInstant()
              .toEpochMilli();
        iso = iso.replace(' ', 'T').replaceFirst("([+-][0-9]{2})([0-9]{2})$", "$1:$2");
        if (iso.endsWith("Z") || iso.endsWith("z"))
          return Instant.parse(iso.replaceFirst("([Tt][0-9]{2}:[0-9]{2})[Zz]$", "$1:00Z"))
              .toEpochMilli();
        var parsed =
            java.time.format.DateTimeFormatter.ISO_DATE_TIME.parseBest(
                iso, OffsetDateTime::from, LocalDateTime::from);
        return parsed instanceof OffsetDateTime offset
            ? offset.toInstant().toEpochMilli()
            : LocalDateTime.from(parsed).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
      } catch (DateTimeException e) {
        throw new IllegalArgumentException("rank-score: invalid timestamp: " + value, e);
      }
    }
    throw new IllegalArgumentException("rank-score: invalid timestamp: " + value);
  }

  public static double hoursBetween(double then, double now) {
    return (now - then) / 3600000;
  }

  public static int sign(double n) {
    return n > 0 ? 1 : n < 0 ? -1 : 0;
  }

  public static double pureScore(Item item) {
    return item.ups - item.downs;
  }

  private static double divisor(Item item, Context ctx) {
    return Math.pow(Math.max(0, hoursBetween(item.createdAt, ctx.now)) + 2, ctx.gravity);
  }

  public static double hnScore(Item item, Context ctx) {
    return (Math.max(0, pureScore(item)) - 1) / divisor(item, ctx);
  }

  public static double recencyScore(Item item, Context ctx) {
    return 1 / divisor(item, ctx);
  }

  public static double redditHotScore(Item item, Context ctx) {
    double score = pureScore(item);
    return sign(score) * Math.log10(Math.max(Math.abs(score), 1))
        - (ctx.now - item.createdAt) / 1000 / 45000;
  }

  public static double redditBestScore(Item item) {
    double n = item.ups + item.downs;
    if (n == 0) return 0;
    double z = 1.2815515655446;
    double p = item.ups / n;
    return Math.max(
        0,
        (p + z * z / (2 * n) - z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n))
            / (1 + z * z / n));
  }

  public static double redditControversialScore(Item item) {
    if (item.ups <= 0 || item.downs <= 0) return 0;
    return (item.ups + item.downs)
        * (Math.min(item.ups, item.downs) / Math.max(item.ups, item.downs));
  }

  public static double rankScore(String algorithm, Item item, Context ctx) {
    return switch (algorithm) {
      case "hn" -> hnScore(item, ctx);
      case "recency" -> recencyScore(item, ctx);
      case "reddit-hot" -> redditHotScore(item, ctx);
      case "reddit-best" -> redditBestScore(item);
      case "reddit-controversial" -> redditControversialScore(item);
      case "score" -> pureScore(item);
      default -> throw new IllegalArgumentException("rank-score: unknown algorithm: " + algorithm);
    };
  }
}
