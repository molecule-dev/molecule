defmodule Molecule.ModelsTest do
  use ExUnit.Case, async: true
  alias Molecule.Models

  test "catalog, successors and pricing agree with published model definitions" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/models.mjs", __DIR__)])
    published = Jason.decode!(json)

    fixture =
      Application.app_dir(:molecule_core, "priv/ai-pricing-contract.json")
      |> File.read!()
      |> Jason.decode!()

    assert Models.all() == published["models"]
    assert Models.get("gpt-6.3-astra")["provider"] == "openai"
    providers = Enum.map(Models.all(), & &1["provider"]) |> Enum.uniq()
    assert Enum.map(Models.available(providers), & &1["id"]) == published["ids"]

    assert Models.ids() == MapSet.new(published["ids"])

    for row <- published["providers"] do
      assert Models.by_provider(row["id"]) == row["all"]
      assert Models.available(MapSet.new([row["id"]])) == row["selectable"]
    end

    for row <- published["tiers"] do
      {:ok, at, _} = DateTime.from_iso8601(row["time"])
      assert Models.base_rates(fixture["model"], at) == row["base"]
      assert Models.peak_pricing(fixture["model"], at) == row["peak"]
      assert Models.long_context_pricing(fixture["model"], at) == row["long"]
    end

    for row <- published["successors"] do
      assert Models.resolve(row["id"]) == row["replacement"]
    end

    assert Models.resolve("unknown") == nil
    assert fixture["pricing"] == published["prices"]
    model = fixture["model"]

    for row <- published["prices"] do
      {:ok, at, _} = DateTime.from_iso8601(row["time"])
      assert Models.effective(model, at) == row["projection"]
      assert Models.rates(model, row["region"], at, row["promptTokens"]) == row["rates"]
      assert Models.multiplier(model, at, row["region"]) == row["multiplier"]
    end
  end
end
