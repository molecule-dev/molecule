using Molecule.Utilities;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class QuizTests
{
  [Fact]
  public async Task PublishedQuestions()
  {
    var expected = JsonNode.Parse(await Published.Run("quiz.mjs"))!;
    Assert.Equal(2492, expected["rows"]!.AsArray().Count);
    foreach (var row in expected["rows"]!.AsArray())
    {
      var grade = Quiz.GradeAnswer(row![0]!.AsObject(), row[1], row[2]!.AsObject());
      Assert.Equal(row[3]!.Deserialize<GradeResult>(JsonSerializerOptions.Web), grade);
    }
    foreach (var row in expected["questions"]!.AsArray()) Assert.Equal(row![1]!.GetValue<bool>(), Quiz.ValidQuestion(row[0]));
    foreach (var row in expected["shapes"]!.AsArray())
    {
      var x = row![0];
      Assert.Equal(row[1]!.GetValue<bool>(), Quiz.ValidOptions(x));
      Assert.Equal(row[2]!.GetValue<bool>(), Quiz.ValidResult(x));
      Assert.Equal(row[3]!.GetValue<bool>(), Quiz.ValidMatch(x));
      Assert.Equal(row[4]!.GetValue<bool>(), Quiz.ValidMatch(x, true));
    }
    foreach (var row in expected["strings"]!.AsArray())
    {
      Assert.Equal(row![2]!.ToString(), Quiz.NormalizeText(row[0]!.ToString()));
      Assert.Equal(row[3]!.GetValue<int>(), Quiz.EditDistance(row[0]!.ToString(), row[1]!.ToString()));
    }
  }
}
