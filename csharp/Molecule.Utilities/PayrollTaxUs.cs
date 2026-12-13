namespace Molecule.Utilities;

public sealed record PreTaxDeductions(long Retirement401k = 0, long HealthPremium = 0);

public sealed record PayrollTaxInput(
  long GrossCents,
  string FilingStatus,
  string PayPeriod,
  long YtdCents,
  string? State = null,
  int? StateAllowances = null,
  PreTaxDeductions? PreTax = null,
  int? Year = null);

public sealed record PayrollTaxResult(
  long FederalCents,
  long FicaCents,
  long MedicareCents,
  long AdditionalMedicareCents,
  long StateCents,
  long PreTaxCents,
  long TaxCents,
  long NetCents);

public sealed record TaxBracket(long ThresholdCents, double Rate);

public static class PayrollTaxUs
{
  public static readonly int[] SupportedTaxYears = [2024, 2025];

  public static readonly IReadOnlyDictionary<string, int> PeriodsPerYear = new Dictionary<string, int>(StringComparer.Ordinal)
  {
    ["weekly"] = 52,
    ["biweekly"] = 26,
    ["semimonthly"] = 24,
    ["monthly"] = 12,
    ["annual"] = 1,
  };

  public static readonly IReadOnlyDictionary<int, IReadOnlyDictionary<string, TaxBracket[]>> FederalBrackets =
    new Dictionary<int, IReadOnlyDictionary<string, TaxBracket[]>>
    {
      [2024] = new Dictionary<string, TaxBracket[]>(StringComparer.Ordinal)
      {
        ["single"] =
        [
          new(0, 0.0), new(6_000_00, 0.1), new(17_600_00, 0.12), new(53_150_00, 0.22),
          new(106_525_00, 0.24), new(197_950_00, 0.32), new(249_725_00, 0.35), new(615_350_00, 0.37),
        ],
        ["married-jointly"] =
        [
          new(0, 0.0), new(16_300_00, 0.1), new(39_500_00, 0.12), new(110_600_00, 0.22),
          new(217_350_00, 0.24), new(400_200_00, 0.32), new(503_750_00, 0.35), new(747_500_00, 0.37),
        ],
        ["married-separately"] =
        [
          new(0, 0.0), new(6_000_00, 0.1), new(17_600_00, 0.12), new(53_150_00, 0.22),
          new(106_525_00, 0.24), new(197_950_00, 0.32), new(249_725_00, 0.35), new(615_350_00, 0.37),
        ],
        ["head-of-household"] =
        [
          new(0, 0.0), new(13_300_00, 0.1), new(29_850_00, 0.12), new(76_400_00, 0.22),
          new(113_800_00, 0.24), new(205_250_00, 0.32), new(257_000_00, 0.35), new(622_650_00, 0.37),
        ],
      },
      [2025] = new Dictionary<string, TaxBracket[]>(StringComparer.Ordinal)
      {
        ["single"] =
        [
          new(0, 0.0), new(6_400_00, 0.1), new(18_325_00, 0.12), new(54_875_00, 0.22),
          new(109_750_00, 0.24), new(203_700_00, 0.32), new(256_925_00, 0.35), new(632_750_00, 0.37),
        ],
        ["married-jointly"] =
        [
          new(0, 0.0), new(17_100_00, 0.1), new(40_950_00, 0.12), new(114_050_00, 0.22),
          new(223_800_00, 0.24), new(411_700_00, 0.32), new(518_150_00, 0.35), new(768_700_00, 0.37),
        ],
        ["married-separately"] =
        [
          new(0, 0.0), new(6_400_00, 0.1), new(18_325_00, 0.12), new(54_875_00, 0.22),
          new(109_750_00, 0.24), new(203_700_00, 0.32), new(256_925_00, 0.35), new(632_750_00, 0.37),
        ],
        ["head-of-household"] =
        [
          new(0, 0.0), new(13_900_00, 0.1), new(30_900_00, 0.12), new(78_750_00, 0.22),
          new(117_250_00, 0.24), new(211_200_00, 0.32), new(264_400_00, 0.35), new(640_250_00, 0.37),
        ],
      },
    };

  public static readonly IReadOnlyDictionary<int, IReadOnlyDictionary<string, long>> FederalStandardDeduction =
    new Dictionary<int, IReadOnlyDictionary<string, long>>
    {
      [2024] = new Dictionary<string, long>(StringComparer.Ordinal)
      {
        ["single"] = 14_600_00,
        ["married-jointly"] = 29_200_00,
        ["married-separately"] = 14_600_00,
        ["head-of-household"] = 21_900_00,
      },
      [2025] = new Dictionary<string, long>(StringComparer.Ordinal)
      {
        ["single"] = 15_000_00,
        ["married-jointly"] = 30_000_00,
        ["married-separately"] = 15_000_00,
        ["head-of-household"] = 22_500_00,
      },
    };

  private static readonly IReadOnlyDictionary<int, long> SsWageBaseCents = new Dictionary<int, long>
  {
    [2024] = 168_600_00,
    [2025] = 176_100_00,
  };

  public static readonly IReadOnlyDictionary<string, long> AdditionalMedicareFilingThresholdCents =
    new Dictionary<string, long>(StringComparer.Ordinal)
    {
      ["single"] = 200_000_00,
      ["married-jointly"] = 250_000_00,
      ["married-separately"] = 125_000_00,
      ["head-of-household"] = 200_000_00,
    };

  private static readonly IReadOnlyDictionary<string, long> CaStandardDeduction =
    new Dictionary<string, long>(StringComparer.Ordinal)
    {
      ["single"] = 5_540_00,
      ["married-jointly"] = 11_080_00,
      ["married-separately"] = 5_540_00,
      ["head-of-household"] = 11_080_00,
    };

  private static readonly TaxBracket[] CaBracketsSingle =
  [
    new(0, 0.011), new(11_257_00, 0.022), new(26_691_00, 0.044), new(42_127_00, 0.066), new(58_485_00, 0.088),
    new(73_926_00, 0.1023), new(377_252_00, 0.1133), new(452_704_00, 0.1243), new(754_504_00, 0.1353), new(1_259_173_00, 0.1463),
  ];

  private static readonly TaxBracket[] CaBracketsMfj =
  [
    new(0, 0.011), new(22_514_00, 0.022), new(53_382_00, 0.044), new(84_254_00, 0.066), new(116_970_00, 0.088),
    new(147_852_00, 0.1023), new(754_504_00, 0.1133), new(905_408_00, 0.1243), new(1_509_008_00, 0.1353), new(2_518_346_00, 0.1463),
  ];

  private static readonly TaxBracket[] NyBracketsSingle =
  [
    new(0, 0.04), new(8_500_00, 0.045), new(11_700_00, 0.0525), new(13_900_00, 0.055), new(80_650_00, 0.06),
    new(215_400_00, 0.0685), new(1_077_550_00, 0.0965), new(5_000_000_00, 0.103), new(25_000_000_00, 0.109),
  ];

  private static readonly TaxBracket[] NyBracketsMfj =
  [
    new(0, 0.04), new(17_150_00, 0.045), new(23_600_00, 0.0525), new(27_900_00, 0.055), new(161_550_00, 0.06),
    new(323_200_00, 0.0685), new(2_155_350_00, 0.0965), new(5_000_000_00, 0.103), new(25_000_000_00, 0.109),
  ];

  private static readonly Lock RegistryGate = new();
  private static readonly Dictionary<string, Func<PayrollTaxInput, double>> StateCalculators =
    new(StringComparer.Ordinal)
    {
      ["CA"] = CaCalculator,
      ["NY"] = NyCalculator,
      ["TX"] = _ => 0,
      ["FL"] = _ => 0,
      ["IL"] = IlCalculator,
      ["MA"] = MaCalculator,
    };

  private static long JsRound(double value) => (long)Math.Floor(value + 0.5);

  public static bool IsSupportedTaxYear(int year) => SupportedTaxYears.Contains(year);

  public static int ResolveTaxYear(int? year = null, TimeProvider? clock = null)
  {
    var resolved = year ?? (clock ?? TimeProvider.System).GetLocalNow().Year;
    if (!IsSupportedTaxYear(resolved))
      throw new InvalidOperationException($"@molecule/api-payroll-tax-us: no tax tables for {resolved}; supported: {string.Join(", ", SupportedTaxYears)}");
    return resolved;
  }

  public static long Annualise(long wageCents, string period) => wageCents * PeriodsPerYear[period];

  public static double ApplyBrackets(long taxableAnnualCents, TaxBracket[] brackets)
  {
    if (taxableAnnualCents <= 0) return 0;
    double tax = 0;
    for (var i = 0; i < brackets.Length; i++)
    {
      var cur = brackets[i];
      var next = i + 1 < brackets.Length ? brackets[i + 1] : null;
      if (taxableAnnualCents <= cur.ThresholdCents) break;
      var upper = next is not null ? Math.Min(taxableAnnualCents, next.ThresholdCents) : taxableAnnualCents;
      var slice = upper - cur.ThresholdCents;
      if (slice > 0) tax += slice * cur.Rate;
      if (next is null || taxableAnnualCents <= next.ThresholdCents) break;
    }
    return tax;
  }

  public static long CalculateFederal(long taxableCents, string filingStatus, string period, int? year = null, TimeProvider? clock = null)
  {
    var resolvedYear = ResolveTaxYear(year, clock);
    if (taxableCents <= 0) return 0;
    var annual = Annualise(taxableCents, period);
    var annualTax = ApplyBrackets(annual, FederalBrackets[resolvedYear][filingStatus]);
    return Math.Max(0, JsRound(annualTax / PeriodsPerYear[period]));
  }

  public static long CalculateSocialSecurity(long ficaWageCents, long ytdCents, int? year = null, TimeProvider? clock = null)
  {
    var cap = SsWageBaseCents[ResolveTaxYear(year, clock)];
    if (ytdCents >= cap) return 0;
    var taxable = Math.Min(ficaWageCents, cap - ytdCents);
    return taxable <= 0 ? 0 : JsRound(taxable * 0.062);
  }

  public static long CalculateMedicare(long ficaWageCents) =>
    ficaWageCents <= 0 ? 0 : JsRound(ficaWageCents * 0.0145);

  public static long CalculateAdditionalMedicare(long ficaWageCents, long ytdCents)
  {
    const long threshold = 200_000_00;
    var newYtd = ytdCents + ficaWageCents;
    if (newYtd <= threshold) return 0;
    var taxable = Math.Min(ficaWageCents, newYtd - threshold);
    return taxable <= 0 ? 0 : JsRound(taxable * 0.009);
  }

  public static long StateTaxableWageCents(PayrollTaxInput input)
  {
    var deductions = (input.PreTax?.Retirement401k ?? 0) + (input.PreTax?.HealthPremium ?? 0);
    return Math.Max(0, input.GrossCents - deductions);
  }

  private static double CaCalculator(PayrollTaxInput input)
  {
    var taxable = StateTaxableWageCents(input);
    if (taxable <= 0) return 0;
    var annual = Annualise(taxable, input.PayPeriod);
    var sd = CaStandardDeduction[input.FilingStatus];
    var brackets = input.FilingStatus == "married-jointly" ? CaBracketsMfj : CaBracketsSingle;
    var annualTax = ApplyBrackets(Math.Max(0, annual - sd), brackets);
    return Math.Max(0, JsRound(annualTax / PeriodsPerYear[input.PayPeriod]));
  }

  private static double NyCalculator(PayrollTaxInput input)
  {
    var taxable = StateTaxableWageCents(input);
    if (taxable <= 0) return 0;
    var annual = Annualise(taxable, input.PayPeriod);
    var brackets = input.FilingStatus == "married-jointly" ? NyBracketsMfj : NyBracketsSingle;
    var annualTax = ApplyBrackets(annual, brackets);
    return Math.Max(0, JsRound(annualTax / PeriodsPerYear[input.PayPeriod]));
  }

  private static double IlCalculator(PayrollTaxInput input)
  {
    var taxable = StateTaxableWageCents(input);
    if (taxable <= 0) return 0;
    var annual = Annualise(taxable, input.PayPeriod);
    var allowances = Math.Max(0, input.StateAllowances ?? 0);
    var afterExemption = Math.Max(0, annual - (long)allowances * 2_775_00);
    var annualTax = afterExemption * 0.0495;
    return Math.Max(0, JsRound(annualTax / PeriodsPerYear[input.PayPeriod]));
  }

  private static double MaCalculator(PayrollTaxInput input)
  {
    var taxable = StateTaxableWageCents(input);
    return taxable <= 0 ? 0 : Math.Max(0, JsRound(taxable * 0.05));
  }

  public static Func<PayrollTaxInput, double>? GetStateCalculator(string state)
  {
    lock (RegistryGate) return StateCalculators.GetValueOrDefault(state.ToUpperInvariant());
  }

  public static void RegisterStateCalculator(string state, Func<PayrollTaxInput, double> fn)
  {
    lock (RegistryGate) StateCalculators[state.ToUpperInvariant()] = fn;
  }

  public static void UnregisterStateCalculator(string state)
  {
    lock (RegistryGate) StateCalculators.Remove(state.ToUpperInvariant());
  }

  public static long CalculateState(PayrollTaxInput input)
  {
    if (string.IsNullOrEmpty(input.State)) return 0;
    var fn = GetStateCalculator(input.State);
    if (fn is null) return 0;
    return Math.Max(0, JsRound(fn(input)));
  }

  public static PayrollTaxResult CalculatePayrollTax(PayrollTaxInput input, TimeProvider? clock = null)
  {
    var year = ResolveTaxYear(input.Year, clock);
    var retirement401k = Math.Max(0, input.PreTax?.Retirement401k ?? 0);
    var healthPremium = Math.Max(0, input.PreTax?.HealthPremium ?? 0);
    var preTaxCents = retirement401k + healthPremium;
    var federalWageCents = Math.Max(0, input.GrossCents - retirement401k - healthPremium);
    var ficaWageCents = Math.Max(0, input.GrossCents - healthPremium);

    var federalCents = CalculateFederal(federalWageCents, input.FilingStatus, input.PayPeriod, year, clock);
    var ficaCents = CalculateSocialSecurity(ficaWageCents, input.YtdCents, year, clock);
    var medicareCents = CalculateMedicare(ficaWageCents);
    var additionalMedicareCents = CalculateAdditionalMedicare(ficaWageCents, input.YtdCents);
    var stateCents = CalculateState(input);
    var taxCents = federalCents + ficaCents + medicareCents + additionalMedicareCents + stateCents;
    var netCents = input.GrossCents - taxCents - preTaxCents;
    return new(federalCents, ficaCents, medicareCents, additionalMedicareCents, stateCents, preTaxCents, taxCents, netCents);
  }
}
