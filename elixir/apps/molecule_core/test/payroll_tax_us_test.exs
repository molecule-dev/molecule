defmodule Molecule.PayrollTaxUSTest do
  use ExUnit.Case, async: true
  alias Molecule.PayrollTaxUS

  test "published US payroll tax 22,400-case SHA-256 contract, helpers and state registry" do
    fixture =
      File.read!(Application.app_dir(:molecule_core, "priv/payroll-tax.json"))
      |> Jason.decode!()

    names = [
      :federalCents,
      :ficaCents,
      :medicareCents,
      :additionalMedicareCents,
      :stateCents,
      :preTaxCents,
      :taxCents,
      :netCents
    ]

    statuses = ["single", "married-jointly", "married-separately", "head-of-household"]
    periods = ["weekly", "biweekly", "semimonthly", "monthly", "annual"]
    states = [nil, "cA", "NY", "TX", "FL", "IL", "MA", "unknown"]
    wages = [0, 11_111, 49_999, 500_000, 3_400_000, 11_529_006, 500_000_000]
    ytds = [0, 16_850_000, 17_600_000, 19_999_000, 20_001_000]

    pre_taxes = {
      nil,
      %{retirement401k: 25_000},
      %{healthPremium: 10_000},
      %{retirement401k: 12_001, healthPremium: 903},
      %{retirement401k: -2_500, healthPremium: 1_001}
    }

    {hash_state, count} =
      for year <- [2024, 2025],
          status <- statuses,
          period <- periods,
          state <- states,
          gross <- wages,
          ytd <- ytds,
          reduce: {:crypto.hash_init(:sha256), 0} do
        {h, idx} ->
          row =
            PayrollTaxUS.calculate_payroll_tax(%{
              year: year,
              filingStatus: status,
              payPeriod: period,
              state: state,
              grossCents: gross,
              ytdCents: ytd,
              preTax: elem(pre_taxes, rem(idx, 5)),
              stateAllowances: rem(idx, 4)
            })

          line = Enum.map_join(names, ",", &Integer.to_string(Map.fetch!(row, &1))) <> "\n"
          {:crypto.hash_update(h, line), idx + 1}
      end

    digest = hash_state |> :crypto.hash_final() |> Base.encode16(case: :lower)
    assert count == fixture["cases"]
    assert digest == fixture["sha256"]

    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/payroll_tax_us.mjs", __DIR__)])
    ref = Jason.decode!(raw)

    assert PayrollTaxUS.supported_tax_years() == ref["supportedYears"]
    assert PayrollTaxUS.supported_tax_year?(2025) == ref["is2025"]
    assert PayrollTaxUS.supported_tax_year?(2020) == ref["is2020"]
    assert_raise ArgumentError, ref["badYearError"], fn -> PayrollTaxUS.resolve_tax_year(2020) end

    for %{"input" => input, "result" => expected} <- ref["results"] do
      actual = PayrollTaxUS.calculate_payroll_tax(input) |> Jason.encode!() |> Jason.decode!()
      assert actual == expected
    end

    assert PayrollTaxUS.calculate_federal(400_000, "single", "biweekly", 2025) ==
             ref["helpers"]["federal"]

    assert PayrollTaxUS.calculate_social_security(400_000, 17_500_000, 2025) ==
             ref["helpers"]["ss"]

    assert PayrollTaxUS.calculate_medicare(400_000) == ref["helpers"]["medicare"]

    assert PayrollTaxUS.calculate_additional_medicare(600_000, 19_800_000) ==
             ref["helpers"]["addMedicare"]

    on_exit(fn -> PayrollTaxUS.reset_state_calculators() end)
    PayrollTaxUS.register_state_calculator("OR", fn inp -> round(inp.grossCents * 0.08) end)

    sample = %{
      grossCents: 100_000,
      filingStatus: "single",
      payPeriod: "biweekly",
      ytdCents: 0,
      state: "or",
      year: 2025
    }

    assert PayrollTaxUS.calculate_state(sample) == ref["customOr"]
    PayrollTaxUS.unregister_state_calculator("OR")
    assert PayrollTaxUS.calculate_state(%{sample | state: "OR"}) == ref["afterUnregister"]
  end
end
