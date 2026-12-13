using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Utilities;

namespace Molecule.Tests;

public class PayrollTaxUsTests
{
  [Fact]
  public async Task PublishedPayrollTaxUs()
  {
    var expected = JsonNode.Parse(await Published.Run("payroll-tax-us.mjs"))!.AsObject();
    static void AssertJson(JsonNode? exp, object actual)
    {
      var obs = JsonSerializer.SerializeToNode(actual, JsonSerializerOptions.Web);
      Assert.True(JsonNode.DeepEquals(exp, obs), $"expected {exp}, got {obs}");
    }

    AssertJson(expected["supportedYears"], PayrollTaxUs.SupportedTaxYears);
    Assert.Equal(
      expected["isSupported"]!.AsArray().Select(n => n!.GetValue<bool>()).ToArray(),
      new[] { PayrollTaxUs.IsSupportedTaxYear(2024), PayrollTaxUs.IsSupportedTaxYear(2025), PayrollTaxUs.IsSupportedTaxYear(2026) });
    AssertJson(expected["periods"], PayrollTaxUs.PeriodsPerYear);
    AssertJson(expected["addMedThresholds"], PayrollTaxUs.AdditionalMedicareFilingThresholdCents);

    PayrollTaxInput[] cases =
    [
      new(500000, "single", "biweekly", 0, "CA", null, new(25000, 10000), 2025),
      new(1200000, "married-jointly", "monthly", 17000000, "NY", null, null, 2024),
      new(2000000, "head-of-household", "semimonthly", 19500000, "IL", 2, null, 2025),
      new(150000, "married-separately", "weekly", 0, "MA", null, null, 2024),
      new(10000000, "single", "annual", 0, "TX", null, null, 2025),
      new(800000, "single", "biweekly", 20000000, "FL", null, null, 2025),
      new(0, "single", "biweekly", 0, "CA", null, null, 2025),
      new(500000, "single", "biweekly", 0, "WA", null, null, 2025),
    ];

    AssertJson(expected["results"], cases.Select(c => PayrollTaxUs.CalculatePayrollTax(c)).ToArray());

    PayrollTaxUs.RegisterStateCalculator("OR", input => Math.Floor(input.GrossCents * 0.08 + 0.5));
    try
    {
      AssertJson(expected["customOr"], PayrollTaxUs.CalculatePayrollTax(new(500000, "single", "biweekly", 0, "or", null, null, 2025)));
    }
    finally
    {
      PayrollTaxUs.UnregisterStateCalculator("OR");
    }
    AssertJson(expected["afterUnreg"], PayrollTaxUs.CalculatePayrollTax(new(500000, "single", "biweekly", 0, "OR", null, null, 2025)));

    var ex = Assert.Throws<InvalidOperationException>(() => PayrollTaxUs.ResolveTaxYear(2026));
    Assert.Equal(expected["badYearError"]!.GetValue<string>(), ex.Message);
  }
}
