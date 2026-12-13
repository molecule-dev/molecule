defmodule Molecule.LookupTest do
  use ExUnit.Case
  alias Molecule.{DrugDatabase, NutritionDatabase, Bond}

  test "published RxNorm concept groups, NDCs, related data and deprecated interaction statuses" do
    check("rx", "drug-database", DrugDatabase, DrugDatabase.RxNorm, 19)
  end

  test "published Open Food Facts search, servings, barcode lookup and throttling" do
    check("food", "nutrition-database", NutritionDatabase, NutritionDatabase.OpenFoodFacts, 13)
  end

  @tag :vendor
  test "live RxNorm search returns a matching generic concept" do
    results =
      DrugDatabase.RxNorm.search_drug([base_url: "https://rxnav.nlm.nih.gov/REST"], "aspirin")

    assert Enum.any?(results, fn row ->
             row.id != "" and String.contains?(String.downcase(row.name), "aspirin")
           end)
  end

  @tag :vendor
  test "live Open Food Facts retrieves a labeled product by barcode" do
    item =
      NutritionDatabase.OpenFoodFacts.get_food(
        [
          base_url: "https://world.openfoodfacts.org",
          user_agent: "Molecule/1.0 (github.com/molecule-dev/molecule)"
        ],
        "3017620422003"
      )

    assert item.barcode == "3017620422003"
    assert item.name != ""
    assert is_number(item.nutrition.calories)
  end

  defp check(kind, key, core, impl, n) do
    prev = Bond.get(key)
    on_exit(fn -> if prev, do: Bond.bond(key, prev), else: Bond.unbond(key) end)
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/lookups.mjs", __DIR__)])
    rows = Enum.filter(Jason.decode!(raw), &(&1["kind"] == kind))
    assert length(rows) == n

    for row <- rows do
      id = make_ref()
      assert length(row["calls"]) == length(row["replies"])
      Process.put(id, Enum.zip(row["calls"], row["replies"]))

      plug = fn conn ->
        [{call, [body | options]} | tail] = Process.get(id)
        Process.put(id, tail)
        assert conn.method == "GET"
        assert Plug.Conn.request_url(conn) == call["url"]

        for {k, v} <- call["headers"],
            do: assert(Plug.Conn.get_req_header(conn, String.downcase(k)) == [v])

        conn =
          if v = Enum.at(options, 1),
            do: Plug.Conn.put_resp_header(conn, "retry-after", v),
            else: conn

        conn
        |> Plug.Conn.put_resp_content_type("application/json")
        |> Plug.Conn.send_resp(List.first(options) || 200, Jason.encode!(body))
      end

      core.set_provider(impl,
        base_url: "https://fixture.invalid/v1",
        plug: plug,
        user_agent: row["config"]["userAgent"]
      )

      op = Molecule.Provider.function(row["method"])

      result =
        try do
          %{"value" => apply(core, op, row["args"])}
        rescue
          e in Molecule.Lookup.Error ->
            error =
              if e.status,
                do: %{status: e.status},
                else: %{code: e.code, retryAfterSeconds: e.retry_after_seconds}

            %{"error" => Map.merge(error, %{name: e.name, message: e.message})}
        end

      assert Jason.decode!(Jason.encode!(result)) == Map.take(row, ["value", "error"])
      assert Process.delete(id) == []
    end
  end
end
