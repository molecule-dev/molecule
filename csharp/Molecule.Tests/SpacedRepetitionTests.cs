using System.Text.Json;
using Molecule.Utilities;
using static Molecule.Utilities.SpacedRepetition;

namespace Molecule.Tests;

public class SpacedRepetitionTests
{
  [Fact]
  public async Task AllFiveReviewSequencesMatchPublishedSm2()
  {
    using var data = JsonDocument.Parse(await Published.Run("sm2.mjs"));
    var defaults = data.RootElement.GetProperty("defaults");
    Assert.Equal(DefaultEaseFactor, defaults[0].GetDouble());
    Assert.Equal(MinEaseFactor, defaults[1].GetDouble());
    var rows = data.RootElement.GetProperty("rows").EnumerateArray();
    var now = DateTimeOffset.Parse("2024-02-29T23:59:59.999Z");
    void Check(ReviewState state, int depth)
    {
      Assert.True(rows.MoveNext());
      var row = rows.Current;
      Assert.Equal(row[0].GetDouble(), state.EaseFactor);
      Assert.Equal(row[1].GetInt32(), state.IntervalDays);
      Assert.Equal(row[2].GetInt32(), state.Repetitions);
      Assert.Equal(row[3].GetInt32(), state.Lapses);
      Assert.Equal(row[4].GetInt64(), state.NextReview.ToUnixTimeMilliseconds());
      if (depth == 0) return;
      for (int grade = 0; grade <= 5; grade++)
        Check(ReviewSm2(state, grade, now), depth - 1);
    }
    var initial = InitialSm2State(now);
    Check(initial, 5);
    Check(ReviewSm2(initial with { IntervalDays = 5, Repetitions = 2 }, 4, now), 0);
    Assert.False(rows.MoveNext());
  }
}
