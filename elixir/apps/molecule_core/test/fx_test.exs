defmodule Molecule.FxTest do
  use ExUnit.Case
  alias Molecule.{Cache, Bond, FxRates}

  def get(_, k) do
    send(self(), {:cache, ["get", k]})

    case Process.get({:cached, k}) do
      nil -> :miss
      v -> {:ok, v}
    end
  end

  def set(_, k, v, opts) do
    send(self(), {:cache, ["set", k, v, opts[:ttl]]})
    Process.put({:cached, k}, v)
    :ok
  end

  setup do
    old = Bond.get("cache")
    Bond.unbond("cache")
    on_exit(fn -> if old, do: Bond.bond("cache", old), else: Bond.unbond("cache") end)
    :ok
  end

  for {kind, mod} <- [{"ecb", FxRates.ECB}, {"openexchange", FxRates.OpenExchange}] do
    test "published #{kind} exchange rates, minor units, historical snapshots and shared cache operations" do
      run_cases(unquote(kind), unquote(mod))
    end
  end

  defp run_cases(kind, mod) do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/fx.mjs", __DIR__), kind])
    runs = Jason.decode!(raw)
    assert length(runs) == 2

    for %{"shared" => shared, "rows" => rows} <- runs do
      if shared, do: Cache.set_provider(__MODULE__, [])
      assert length(rows) >= 15

      plug = fn conn ->
        [next | requests] = Process.get(:requests)
        Process.put(:requests, requests)
        assert Plug.Conn.request_url(conn) == next["url"]
        assert Plug.Conn.get_req_header(conn, "accept") == [next["accept"]]
        Plug.Conn.send_resp(conn, next["status"], next["raw"])
      end

      opts = [app_id: "fixture", base_url: "https://example.test/fixture", plug: plug]

      Enum.reduce(rows, nil, fn row, pid ->
        pid =
          if !pid or row["reset"], do: start_supervised!({mod, opts}, id: make_ref()), else: pid

        Process.put(:requests, row["requests"])

        call = fn ->
          apply(mod, row["op"] |> Macro.underscore() |> String.to_existing_atom(), [
            pid | row["args"]
          ])
        end

        if row["error"] do
          assert_raise RuntimeError, row["error"], call
        else
          assert call.() == row["value"]
        end

        assert Process.delete(:requests) == []

        for expected <- row["cache"] do
          assert_received {:cache, actual}
          assert actual == expected
        end

        refute_received {:cache, _}
        pid
      end)
    end
  end

  @tag :vendor
  test "live ECB feed publishes EUR pivot and positive USD and JPY rates" do
    pid = start_supervised!({FxRates.ECB, base_url: "https://www.ecb.europa.eu/stats/eurofxref"})
    %{"pivot" => "EUR", "asOf" => date, "rates" => rates} = FxRates.ECB.get_daily_rates(pid, nil)
    assert {:ok, _, 0} = DateTime.from_iso8601(date)
    assert rates["EUR"] == 1
    for k <- ~w(USD JPY), do: assert(is_number(rates[k]) and rates[k] > 0)
  end
end
