defmodule Molecule.PayrollTaxUS do
  @moduledoc "US federal, FICA, Medicare and state per-paycheck tax withholding calculator."

  @supported_years [2024, 2025]
  @periods %{
    "weekly" => 52,
    "biweekly" => 26,
    "semimonthly" => 24,
    "monthly" => 12,
    "annual" => 1
  }

  @federal_brackets %{
    2024 => %{
      "single" => [
        {0, 0.0},
        {600_000, 0.1},
        {1_760_000, 0.12},
        {5_315_000, 0.22},
        {10_652_500, 0.24},
        {19_795_000, 0.32},
        {24_972_500, 0.35},
        {61_535_000, 0.37}
      ],
      "married-jointly" => [
        {0, 0.0},
        {1_630_000, 0.1},
        {3_950_000, 0.12},
        {11_060_000, 0.22},
        {21_735_000, 0.24},
        {40_020_000, 0.32},
        {50_375_000, 0.35},
        {74_750_000, 0.37}
      ],
      "married-separately" => [
        {0, 0.0},
        {600_000, 0.1},
        {1_760_000, 0.12},
        {5_315_000, 0.22},
        {10_652_500, 0.24},
        {19_795_000, 0.32},
        {24_972_500, 0.35},
        {61_535_000, 0.37}
      ],
      "head-of-household" => [
        {0, 0.0},
        {1_330_000, 0.1},
        {2_985_000, 0.12},
        {7_640_000, 0.22},
        {11_380_000, 0.24},
        {20_525_000, 0.32},
        {25_700_000, 0.35},
        {62_265_000, 0.37}
      ]
    },
    2025 => %{
      "single" => [
        {0, 0.0},
        {640_000, 0.1},
        {1_832_500, 0.12},
        {5_487_500, 0.22},
        {10_975_000, 0.24},
        {20_370_000, 0.32},
        {25_692_500, 0.35},
        {63_275_000, 0.37}
      ],
      "married-jointly" => [
        {0, 0.0},
        {1_710_000, 0.1},
        {4_095_000, 0.12},
        {11_405_000, 0.22},
        {22_380_000, 0.24},
        {41_170_000, 0.32},
        {51_815_000, 0.35},
        {76_870_000, 0.37}
      ],
      "married-separately" => [
        {0, 0.0},
        {640_000, 0.1},
        {1_832_500, 0.12},
        {5_487_500, 0.22},
        {10_975_000, 0.24},
        {20_370_000, 0.32},
        {25_692_500, 0.35},
        {63_275_000, 0.37}
      ],
      "head-of-household" => [
        {0, 0.0},
        {1_390_000, 0.1},
        {3_090_000, 0.12},
        {7_875_000, 0.22},
        {11_725_000, 0.24},
        {21_120_000, 0.32},
        {26_440_000, 0.35},
        {64_025_000, 0.37}
      ]
    }
  }

  @federal_standard_deduction %{
    2024 => %{
      "single" => 1_460_000,
      "married-jointly" => 2_920_000,
      "married-separately" => 1_460_000,
      "head-of-household" => 2_190_000
    },
    2025 => %{
      "single" => 1_500_000,
      "married-jointly" => 3_000_000,
      "married-separately" => 1_500_000,
      "head-of-household" => 2_250_000
    }
  }

  @ss_wage_base %{2024 => 16_860_000, 2025 => 17_610_000}
  @additional_medicare_filing_threshold %{
    "single" => 20_000_000,
    "married-jointly" => 25_000_000,
    "married-separately" => 12_500_000,
    "head-of-household" => 20_000_000
  }

  @ca_standard_deduction %{
    "single" => 554_000,
    "married-jointly" => 1_108_000,
    "married-separately" => 554_000,
    "head-of-household" => 1_108_000
  }

  @ca_brackets_single [
    {0, 0.011},
    {1_125_700, 0.022},
    {2_669_100, 0.044},
    {4_212_700, 0.066},
    {5_848_500, 0.088},
    {7_392_600, 0.1023},
    {37_725_200, 0.1133},
    {45_270_400, 0.1243},
    {75_450_400, 0.1353},
    {125_917_300, 0.1463}
  ]

  @ca_brackets_mfj [
    {0, 0.011},
    {2_251_400, 0.022},
    {5_338_200, 0.044},
    {8_425_400, 0.066},
    {11_697_000, 0.088},
    {14_785_200, 0.1023},
    {75_450_400, 0.1133},
    {90_540_800, 0.1243},
    {150_900_800, 0.1353},
    {251_834_600, 0.1463}
  ]

  @ny_brackets_single [
    {0, 0.04},
    {850_000, 0.045},
    {1_170_000, 0.0525},
    {1_390_000, 0.055},
    {8_065_000, 0.06},
    {21_540_000, 0.0685},
    {107_755_000, 0.0965},
    {500_000_000, 0.103},
    {2_500_000_000, 0.109}
  ]

  @ny_brackets_mfj [
    {0, 0.04},
    {1_715_000, 0.045},
    {2_360_000, 0.0525},
    {2_790_000, 0.055},
    {16_155_000, 0.06},
    {32_320_000, 0.0685},
    {215_535_000, 0.0965},
    {500_000_000, 0.103},
    {2_500_000_000, 0.109}
  ]

  @state_registry :molecule_payroll_state_calculators

  def supported_tax_years, do: @supported_years
  def periods_per_year, do: @periods
  def federal_standard_deduction, do: @federal_standard_deduction
  def additional_medicare_filing_threshold_cents, do: @additional_medicare_filing_threshold

  def supported_tax_year?(year), do: year in @supported_years

  def resolve_tax_year(year \\ nil) do
    resolved = year || Date.utc_today().year

    unless supported_tax_year?(resolved) do
      raise ArgumentError,
            "@molecule/api-payroll-tax-us: no tax tables for #{resolved}; supported: #{Enum.join(@supported_years, ", ")}"
    end

    resolved
  end

  def annualise(wage_cents, period), do: wage_cents * Map.fetch!(@periods, to_string(period))

  def apply_brackets(taxable_annual_cents, _brackets) when taxable_annual_cents <= 0, do: 0

  def apply_brackets(taxable_annual_cents, brackets) do
    brackets
    |> Enum.chunk_every(2, 1)
    |> Enum.reduce_while(0.0, fn
      [{threshold, rate}, {next_threshold, _}], acc ->
        if taxable_annual_cents <= threshold do
          {:halt, acc}
        else
          upper = min(taxable_annual_cents, next_threshold)
          slice = upper - threshold
          acc = if slice > 0, do: acc + slice * rate, else: acc
          if taxable_annual_cents <= next_threshold, do: {:halt, acc}, else: {:cont, acc}
        end

      [{threshold, rate}], acc ->
        if taxable_annual_cents <= threshold do
          {:halt, acc}
        else
          slice = taxable_annual_cents - threshold
          {:halt, if(slice > 0, do: acc + slice * rate, else: acc)}
        end
    end)
  end

  def calculate_federal(taxable_cents, filing_status, period, year \\ nil) do
    resolved_year = resolve_tax_year(year)

    if taxable_cents <= 0 do
      0
    else
      annual = annualise(taxable_cents, period)
      brackets = @federal_brackets[resolved_year][to_string(filing_status)]
      annual_tax = apply_brackets(annual, brackets)
      per_period = annual_tax / Map.fetch!(@periods, to_string(period))
      max(0, js_round(per_period))
    end
  end

  def calculate_social_security(fica_wage_cents, ytd_cents, year \\ nil) do
    cap = @ss_wage_base[resolve_tax_year(year)]

    if ytd_cents >= cap do
      0
    else
      taxable = min(fica_wage_cents, cap - ytd_cents)
      if taxable <= 0, do: 0, else: js_round(taxable * 0.062)
    end
  end

  def calculate_medicare(fica_wage_cents) when fica_wage_cents <= 0, do: 0
  def calculate_medicare(fica_wage_cents), do: js_round(fica_wage_cents * 0.0145)

  def calculate_additional_medicare(fica_wage_cents, ytd_cents) do
    threshold = 20_000_000
    new_ytd = ytd_cents + fica_wage_cents

    if new_ytd <= threshold do
      0
    else
      taxable = min(fica_wage_cents, new_ytd - threshold)
      if taxable <= 0, do: 0, else: js_round(taxable * 0.009)
    end
  end

  def state_taxable_wage_cents(input) do
    pre = field(input, :preTax) || %{}
    deductions = (field(pre, :retirement401k) || 0) + (field(pre, :healthPremium) || 0)
    max(0, field(input, :grossCents) - deductions)
  end

  def get_state_calculator(state) when is_binary(state) do
    code = String.upcase(state)
    overrides = :persistent_term.get(@state_registry, %{})

    case Map.fetch(overrides, code) do
      {:ok, :deleted} -> nil
      {:ok, fun} -> fun
      :error -> builtin_state_calculator(code)
    end
  end

  def register_state_calculator(state, fun) when is_binary(state) and is_function(fun, 1) do
    code = String.upcase(state)
    overrides = :persistent_term.get(@state_registry, %{})
    :persistent_term.put(@state_registry, Map.put(overrides, code, fun))
    :ok
  end

  def unregister_state_calculator(state) when is_binary(state) do
    code = String.upcase(state)
    overrides = :persistent_term.get(@state_registry, %{})
    :persistent_term.put(@state_registry, Map.put(overrides, code, :deleted))
    :ok
  end

  def reset_state_calculators do
    :persistent_term.erase(@state_registry)
    :ok
  end

  def calculate_state(input) do
    case field(input, :state) do
      s when s in [nil, ""] ->
        0

      state ->
        case get_state_calculator(state) do
          nil -> 0
          fun -> max(0, js_round(fun.(input)))
        end
    end
  end

  def calculate_payroll_tax(input) do
    year = resolve_tax_year(field(input, :year))
    pre = field(input, :preTax) || %{}
    retirement_401k = max(0, field(pre, :retirement401k) || 0)
    health_premium = max(0, field(pre, :healthPremium) || 0)
    pre_tax_cents = retirement_401k + health_premium
    gross_cents = field(input, :grossCents)
    ytd_cents = field(input, :ytdCents)
    filing_status = field(input, :filingStatus)
    pay_period = field(input, :payPeriod)

    federal_wage_cents = max(0, gross_cents - retirement_401k - health_premium)
    fica_wage_cents = max(0, gross_cents - health_premium)

    federal_cents = calculate_federal(federal_wage_cents, filing_status, pay_period, year)
    fica_cents = calculate_social_security(fica_wage_cents, ytd_cents, year)
    medicare_cents = calculate_medicare(fica_wage_cents)
    additional_medicare_cents = calculate_additional_medicare(fica_wage_cents, ytd_cents)
    state_cents = calculate_state(input)

    tax_cents =
      federal_cents + fica_cents + medicare_cents + additional_medicare_cents + state_cents

    net_cents = gross_cents - tax_cents - pre_tax_cents

    %{
      federalCents: federal_cents,
      ficaCents: fica_cents,
      medicareCents: medicare_cents,
      additionalMedicareCents: additional_medicare_cents,
      stateCents: state_cents,
      preTaxCents: pre_tax_cents,
      taxCents: tax_cents,
      netCents: net_cents
    }
  end

  defp builtin_state_calculator("CA"), do: &ca_calculator/1
  defp builtin_state_calculator("NY"), do: &ny_calculator/1
  defp builtin_state_calculator("TX"), do: fn _ -> 0 end
  defp builtin_state_calculator("FL"), do: fn _ -> 0 end
  defp builtin_state_calculator("IL"), do: &il_calculator/1
  defp builtin_state_calculator("MA"), do: &ma_calculator/1
  defp builtin_state_calculator(_), do: nil

  defp ca_calculator(input) do
    taxable = state_taxable_wage_cents(input)

    if taxable <= 0 do
      0
    else
      period = field(input, :payPeriod)
      annual = annualise(taxable, period)
      status = to_string(field(input, :filingStatus))
      sd = @ca_standard_deduction[status]
      brackets = if status == "married-jointly", do: @ca_brackets_mfj, else: @ca_brackets_single
      annual_tax = apply_brackets(max(0, annual - sd), brackets)
      max(0, js_round(annual_tax / Map.fetch!(@periods, to_string(period))))
    end
  end

  defp ny_calculator(input) do
    taxable = state_taxable_wage_cents(input)

    if taxable <= 0 do
      0
    else
      period = field(input, :payPeriod)
      annual = annualise(taxable, period)
      status = to_string(field(input, :filingStatus))
      brackets = if status == "married-jointly", do: @ny_brackets_mfj, else: @ny_brackets_single
      annual_tax = apply_brackets(annual, brackets)
      max(0, js_round(annual_tax / Map.fetch!(@periods, to_string(period))))
    end
  end

  defp il_calculator(input) do
    taxable = state_taxable_wage_cents(input)

    if taxable <= 0 do
      0
    else
      period = field(input, :payPeriod)
      annual = annualise(taxable, period)
      allowances = max(0, field(input, :stateAllowances) || 0)
      after_exemption = max(0, annual - allowances * 277_500)
      annual_tax = after_exemption * 0.0495
      max(0, js_round(annual_tax / Map.fetch!(@periods, to_string(period))))
    end
  end

  defp ma_calculator(input) do
    taxable = state_taxable_wage_cents(input)
    if taxable <= 0, do: 0, else: max(0, js_round(taxable * 0.05))
  end

  defp js_round(n) when is_integer(n), do: n
  defp js_round(n) when is_float(n), do: floor(n + 0.5)

  defp field(map, atom) do
    case Map.fetch(map, atom) do
      {:ok, v} -> v
      :error -> Map.get(map, Atom.to_string(atom))
    end
  end
end
