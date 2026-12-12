namespace Molecule.Utilities;

public sealed record ReviewState(double EaseFactor, int IntervalDays, int Repetitions, int Lapses, DateTimeOffset NextReview);

public static class SpacedRepetition
{
  public const double DefaultEaseFactor = 2.5;
  public const double MinEaseFactor = 1.3;

  public static ReviewState InitialSm2State(DateTimeOffset? now = null) =>
      new(DefaultEaseFactor, 0, 0, 0, now ?? DateTimeOffset.UtcNow);

  public static ReviewState ReviewSm2(ReviewState state, int quality, DateTimeOffset? now = null)
  {
    ArgumentOutOfRangeException.ThrowIfNegative(quality);
    ArgumentOutOfRangeException.ThrowIfGreaterThan(quality, 5);
    var distance = 5 - quality;
    var ease = Math.Max(MinEaseFactor, state.EaseFactor + (0.1 - distance * (0.08 + distance * 0.02)));
    var repetitions = quality < 3 ? 0 : state.Repetitions + 1;
    var days = repetitions switch
    {
      0 or 1 => 1,
      2 => 6,
      _ => checked((int)Math.Round(state.IntervalDays * ease, MidpointRounding.AwayFromZero))
    };
    return new(ease, days, repetitions, state.Lapses + (quality < 3 ? 1 : 0),
        (now ?? DateTimeOffset.UtcNow).ToUniversalTime().AddDays(days));
  }
}
