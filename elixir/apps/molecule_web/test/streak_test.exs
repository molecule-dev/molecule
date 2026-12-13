defmodule MoleculeWeb.StreakTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 21})
      |> put_req_header("content-type", "application/json")

    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    MoleculeWeb.Endpoint.call(conn, [])
  end

  alias Molecule.Streak

  defp normalize(%{"state" => s} = row), do: %{row | "state" => normalize(s)}

  defp normalize(%{"last_activity_date" => stamp} = s) when is_binary(stamp) do
    assert {:ok, _, 0} = DateTime.from_iso8601(stamp)
    %{s | "last_activity_date" => :server_time}
  end

  defp normalize(s), do: s

  test "published streak boundaries, freeze limits, audits and authenticated route ownership" do
    signup =
      request(:post, "/api/users", %{
        email: Ecto.UUID.generate() <> "@example.test",
        name: "Ada",
        password: Ecto.UUID.generate()
      })

    token = signup.resp_cookies["token"].value
    uid = Jason.decode!(signup.resp_body)["user"]["id"]
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/streak.mjs", __DIR__), uid])
    data = Jason.decode!(raw)
    assert length(data["engine"]) == 84

    for row <- data["engine"] do
      assert Streak.compute_streak_update(row["previous"], row["config"], row["when"]) ==
               row["update"]

      assert Streak.consume_freeze_update(row["previous"], row["config"]) == row["consume"]
      assert Streak.stale?(row["previous"], row["config"], row["when"]) == row["stale"]
    end

    assert length(data["service"]) == 12

    for row <- data["service"] do
      value =
        case row["op"] do
          "getStreak" -> Streak.get_streak(uid, "daily")
          "auditStreak" -> Streak.audit_streak(uid, data["config"], row["when"])
          "consumeFreeze" -> Streak.consume_freeze(uid, data["config"])
          "recordActivity" -> Streak.record_activity(uid, data["config"], row["when"])
        end

      assert value == row["value"]
    end

    previous = Streak.get_config_resolver()

    on_exit(fn ->
      if previous, do: Streak.set_config_resolver(previous), else: Streak.clear_config_resolver()
    end)

    Streak.set_config_resolver(fn %{activityKind: "walk", userId: ^uid} ->
      %{"freezes_per_period" => 1, "activity_kind" => "ignored"}
    end)

    assert length(data["routes"]) == 16

    for row <- data["routes"] do
      payload = %{userId: "other", current_streak: 999, freezes_per_period: 100}

      conn =
        request(
          String.to_existing_atom(row["method"]),
          "/api" <> row["path"],
          payload,
          if(row["userId"], do: token)
        )

      assert conn.status == row["status"]
      assert normalize(Jason.decode!(conn.resp_body)) == normalize(row["body"])
    end

    assert Streak.clear_config_resolver()
    refute Streak.clear_config_resolver()
    Streak.set_config_resolver(fn _ -> raise "offline" end)
    assert Streak.resolve_config(uid, "walk") == %{"activity_kind" => "walk"}
    cap = %{"activity_kind" => "concurrent", "freezes_per_period" => 2}
    Streak.record_activity(uid, cap)

    results =
      1..6
      |> Task.async_stream(fn _ -> Streak.consume_freeze(uid, cap)["freezeConsumed"] end,
        max_concurrency: 3
      )
      |> Enum.to_list()

    assert Enum.count(results, &(&1 == {:ok, true})) == 2
    assert Enum.count(results, &(&1 == {:ok, false})) == 4
  end
end
