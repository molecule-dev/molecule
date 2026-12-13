using System.Text.Json.Nodes;
using Molecule.Utilities;
using Xunit;

namespace Molecule.Tests;

public sealed class FormulaEngineTests
{
  [Fact]
  public async Task FormulasFunctionsRecomputeAndCyclesMatchPublishedFormulaEngine()
  {
    var expected = (await Published.RunJson("formula-engine.mjs", "{}")).AsObject();
    var opts = new EvaluateOptions(() => DateTimeOffset.Parse("2026-05-01T12:30:00.000Z"));

    var sheet = new FormulaSheet();
    sheet.SetValue("A1", 10, opts);
    sheet.SetValue("A2", 20, opts);
    sheet.SetValue("A3", 30, opts);
    sheet.SetValue("B1", "apple", opts);
    sheet.SetValue("B2", "apricot", opts);
    sheet.SetValue("B3", "banana", opts);
    sheet.SetFormula("C1", "=SUM(A1:A3)", opts);
    sheet.SetFormula("C2", "=AVERAGE(A1:A3)", opts);
    sheet.SetFormula("C3", "=COUNTIF(B1:B3, \"ap*\")", opts);
    sheet.SetFormula("C4", "=SUMIF(A1:A3, \">15\")", opts);
    sheet.SetFormula("C5", "=IF(C1>=60, \"high\", \"low\")", opts);
    sheet.SetFormula("C6", "=IFS(A1>20, \"x\", A2=20, \"twenty\")", opts);
    sheet.SetFormula("C7", "=SWITCH(B3, \"apple\", 1, \"banana\", 2, 0)", opts);
    sheet.SetFormula("C8", "=IFERROR(10/0, -1)", opts);
    sheet.SetFormula("C9", "=CONCAT(UPPER(LEFT(B1, 3)), \"-\", LOWER(RIGHT(B3, 2)), \"-\", LEN(TRIM(\"  a   b  \")))", opts);
    sheet.SetFormula("C10", "=SUBSTITUTE(\"a-b-a-c\", \"a\", \"X\", 2)", opts);
    sheet.SetFormula("C11", "=ROUND(3.14159, 2) + MOD(-7, 4) + POWER(2, 3) + CEILING(2.1, 0.5) + FLOOR(2.9, 0.5)", opts);
    sheet.SetFormula("C12", "=DATEDIFF(DATE(2025, 1, 15), DATE(2026, 5, 1), \"M\")", opts);
    sheet.SetFormula("C13", "=YEAR(TODAY()) * 10000 + MONTH(TODAY()) * 100 + DAY(TODAY())", opts);
    sheet.SetFormula("C14", "=50% + 2^3^2", opts);
    sheet.SetFormula("C15", "=1/0", opts);
    sheet.SetFormula("C16", "=NOPE(1)", opts);

    var initial = expected["initial"]!.AsObject();
    for (var r = 1; r <= 16; r++)
      AssertCellEqual(initial[$"C{r}"], sheet.GetValue($"C{r}"));

    sheet.SetValue("A1", 100, opts);
    var afterUpdate = expected["afterUpdate"]!.AsObject();
    AssertCellEqual(afterUpdate["C1"], sheet.GetValue("C1"));
    AssertCellEqual(afterUpdate["C2"], sheet.GetValue("C2"));
    AssertCellEqual(afterUpdate["C4"], sheet.GetValue("C4"));

    sheet.SetFormula("D1", "=D2+1", opts);
    sheet.SetFormula("D2", "=D1+1", opts);
    var circular = expected["circular"]!.AsObject();
    AssertCellEqual(circular["D1"], sheet.GetValue("D1"));
    AssertCellEqual(circular["D2"], sheet.GetValue("D2"));
  }

  private static void AssertCellEqual(JsonNode? expected, object? actual)
  {
    if (expected is JsonObject errObj && errObj["type"]?.GetValue<string>() == "error")
    {
      var err = Assert.IsType<FormulaError>(actual);
      Assert.Equal(errObj["code"]!.GetValue<string>(), err.Code);
      return;
    }
    if (expected is null) { Assert.Null(actual); return; }
    switch (expected.GetValueKind())
    {
      case System.Text.Json.JsonValueKind.Number:
        Assert.Equal(expected.GetValue<double>(), Assert.IsType<double>(actual), 9);
        break;
      case System.Text.Json.JsonValueKind.String:
        Assert.Equal(expected.GetValue<string>(), Assert.IsType<string>(actual));
        break;
      case System.Text.Json.JsonValueKind.True:
      case System.Text.Json.JsonValueKind.False:
        Assert.Equal(expected.GetValue<bool>(), Assert.IsType<bool>(actual));
        break;
      default:
        Assert.Fail($"Unexpected expected JSON kind {expected.GetValueKind()}");
        break;
    }
  }
}
