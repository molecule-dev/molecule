defmodule Molecule.LeaderboardTest do
  use ExUnit.Case
  alias Molecule.Leaderboard, as: Board
  alias Molecule.Database, as: DB

  test "published leaderboard aggregations, stable ties, pagination, scope isolation and stored rollups" do
    key = Ecto.UUID.generate()

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/leaderboard.mjs", __DIR__), key])

    data = Jason.decode!(raw)
    where = [%{"field" => "metric", "operator" => "=", "value" => key}]

    on_exit(fn ->
      Board.delete_events(key)
      DB.delete_many("leaderboard_rollups", where)
    end)

    assert length(data["rows"]) == 180

    for row <- data["rows"] do
      opts = row["options"]
      assert Board.resolve_window(opts["window"], opts["now"]) == row["resolved"]
      assert Board.compute_leaderboard(data["events"], opts, row["aggregation"]) == row["board"]
    end

    assert length(data["errors"]) == 4

    for row <- data["errors"] do
      assert_raise ArgumentError, row["message"], fn ->
        Board.compute_leaderboard(data["events"], row["options"])
      end
    end

    for e <- data["events"] do
      assert :ok = Board.record_metric(e["user_id"], key, e["value"], e["when"], e["scopeKey"])
    end

    assert length(data["service"]) == 11

    for s <- data["service"] do
      row = Enum.at(data["rows"], s["i"])
      assert Board.get_leaderboard(row["options"], row["aggregation"]) == s["result"]
      assert Board.rollup_leaderboard(row["options"], row["aggregation"]) == s["rollup"]
    end

    actual =
      DB.find_many("leaderboard_rollups", %{"where" => where}) |> Enum.map(&Map.delete(&1, "id"))

    assert Enum.sort(actual) == Enum.sort(data["stored"])
    Board.delete_events(key, "team")
    assert Board.get_leaderboard(Enum.at(data["rows"], 1)["options"]) == data["deleted"]
    assert Board.get_leaderboard(hd(data["rows"])["options"]) == hd(data["rows"])["board"]
    Board.delete_events(key)
    assert Board.get_leaderboard(hd(data["rows"])["options"]) == []
  end
end
