using Molecule.Core;
using System.Text.Json;
namespace Molecule.Tests;

public class OverlapTests
{
  [Fact]
  public async Task PublishedParagraphs()
  {
    var cases = JsonSerializer.Deserialize<JsonElement[]>(await Published.Run("overlap.mjs"))!;
    Assert.Equal(126, cases.Length);
    var provider = new TextOverlap();
    foreach (var row in cases)
    {
      var expected = row.GetProperty("expected");
      var actual = provider.Attribute(row.GetProperty("input"));
      Assert.True(JsonElement.DeepEquals(expected, actual), $"expected {expected} got {actual}");
    }
  }
}
