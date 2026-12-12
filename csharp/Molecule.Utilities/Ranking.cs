using System.Globalization;

namespace Molecule.Utilities;

public readonly record struct RankItem(double Ups, double Downs, double CreatedAt);
public readonly record struct RankContext(double Now, double Gravity = 1.8);

public static class Ranking
{
  public static double ToEpochMs(DateTimeOffset value) => value.ToUnixTimeMilliseconds();
  public static double ToEpochMs(double value) => double.IsFinite(value) ? value : throw new FormatException($"rank-score: invalid timestamp: {value.ToString(CultureInfo.InvariantCulture)}");
  public static double ToEpochMs(string value) => DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date) ? ToEpochMs(date) : throw new FormatException($"rank-score: invalid timestamp: {value}");
  public static double HoursBetween(double then, double now) => (now - then) / 3600000;
  public static int Sign(double value) => value > 0 ? 1 : value < 0 ? -1 : 0;
  public static double PureScore(RankItem item) => item.Ups - item.Downs;
  private static double Decay(RankItem item, RankContext context) => Math.Pow(Math.Max(0, HoursBetween(ToEpochMs(item.CreatedAt), ToEpochMs(context.Now))) + 2, context.Gravity);
  public static double HnScore(RankItem item, RankContext context) => (Math.Max(0, PureScore(item)) - 1) / Decay(item, context);
  public static double RecencyScore(RankItem item, RankContext context) => 1 / Decay(item, context);
  public static double RedditHotScore(RankItem item, RankContext context)
  {
    var score = PureScore(item);
    return Sign(score) * Math.Log10(Math.Max(1, Math.Abs(score))) - (ToEpochMs(context.Now) - ToEpochMs(item.CreatedAt)) / 1000 / 45000;
  }
  public static double RedditControversialScore(RankItem item) => item.Ups <= 0 || item.Downs <= 0 ? 0 :
      (item.Ups + item.Downs) * (Math.Min(item.Ups, item.Downs) / Math.Max(item.Ups, item.Downs));
  public static double RedditBestScore(RankItem item)
  {
    var n = item.Ups + item.Downs;
    if (n == 0) return 0;
    const double z = 1.2815515655446;
    var p = item.Ups / n;
    var bound = p + z * z / (2 * n) - z * Math.Sqrt((p * (1 - p) + z * z / (4 * n)) / n);
    return Math.Max(0, bound / (1 + z * z / n));
  }

  public static double RankScore(string algorithm, RankItem item, RankContext context) => algorithm switch
  {
    "hn" => HnScore(item, context),
    "reddit-hot" => RedditHotScore(item, context),
    "reddit-best" => RedditBestScore(item),
    "reddit-controversial" => RedditControversialScore(item),
    "score" => PureScore(item),
    "recency" => RecencyScore(item, context),
    _ => throw new ArgumentException($"rank-score: unknown algorithm: {algorithm}")
  };
}
