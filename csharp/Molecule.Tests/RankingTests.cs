using System.Text.Json;
using Molecule.Utilities;
using static Molecule.Utilities.Ranking;

namespace Molecule.Tests;

public sealed class RankingTests
{
  [Fact]
  public async Task PublishedScoresCoverAllAlgorithmsAndTimestampConversions()
  {
    using var data = JsonDocument.Parse(await Published.Run("rank.mjs"));
    var result = data.RootElement;
    var rows = result.GetProperty("rows");
    Assert.Equal(720, rows.GetArrayLength());
    foreach (var row in rows.EnumerateArray())
    {
      var item = new RankItem(row.GetProperty("ups").GetDouble(), row.GetProperty("downs").GetDouble(), row.GetProperty("createdAt").GetDouble());
      var now = row.GetProperty("now").GetDouble();
      var context = row.TryGetProperty("gravity", out var gravity) ? new RankContext(now, gravity.GetDouble()) : new RankContext(now);
      var expected = row.GetProperty("score").GetDouble();
      var actual = RankScore(row.GetProperty("algorithm").GetString()!, item, context);
      Assert.Equal(expected, actual, Math.Max(1, Math.Abs(expected)) * 1e-14);
    }
    var iso = result.GetProperty("iso").GetString()!;
    Assert.Equal(result.GetProperty("epoch").GetDouble(), ToEpochMs(iso));
    Assert.Equal(result.GetProperty("date").GetDouble(), ToEpochMs(DateTimeOffset.Parse(iso)));
    Assert.Equal(result.GetProperty("hours").GetDouble(), HoursBetween(200, 150));
    Assert.Equal(result.GetProperty("signs").Deserialize<int[]>(), new[] { Sign(-1), Sign(0), Sign(1), Sign(double.NaN) });
    var errors = result.GetProperty("errors");
    Assert.Equal(errors[0].GetString(), Assert.Throws<FormatException>(() => ToEpochMs("bad")).Message);
    Assert.Equal(errors[1].GetString(), Assert.Throws<FormatException>(() => ToEpochMs(double.PositiveInfinity)).Message);
    Assert.Equal(errors[2].GetString(), Assert.Throws<ArgumentException>(() => RankScore("bad", default, default)).Message);
  }
}
