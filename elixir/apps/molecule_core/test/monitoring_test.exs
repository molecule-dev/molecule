defmodule Molecule.MonitoringTest do
  use ExUnit.Case
  alias Molecule.{Bond, Cache, Monitoring}
  alias Molecule.Monitoring.Default

  setup_all do
    port =
      Port.open({:spawn_executable, System.find_executable("node")}, [
        :binary,
        :exit_status,
        {:line, 65536},
        {:args, [Path.expand("../../../reference/monitoring.mjs", __DIR__)]}
      ])

    receive do
      {^port, {:data, {:eol, line}}} -> %{npm: Jason.decode!(line)}
      {^port, {:exit_status, status}} -> flunk("Node fixture exited with #{status}")
    after
      10000 -> flunk("Monitoring fixture timeout")
    end
  end

  setup do
    initial = for type <- ~w(database cache monitoring logger), do: {type, Bond.get(type)}

    on_exit(fn ->
      for {type, p} <- initial do
        if p, do: Bond.bond(type, p), else: Bond.unbond(type)
      end
    end)
  end

  defp json(v), do: Jason.decode!(Jason.encode!(v))
  defp check(c), do: Map.merge(Map.take(c, [:name, :category]), c.check.())

  defp normalize(%{"latencyMs" => ms} = row) do
    assert is_integer(ms) and ms >= 0

    row =
      if row["status"] == "degraded" and row["category"] == "external" do
        assert ms > 1
        assert row["message"] == "Response time #{ms}ms exceeded threshold 1ms."
        Map.delete(row, "message")
      else
        row
      end

    if row["name"] == "alpha" and row["status"] == "degraded",
      do: row,
      else: Map.delete(row, "latencyMs")
  end

  defp normalize(row), do: row

  test "published database, cache, HTTP and bond health checks", %{npm: n} do
    refute Monitoring.has_provider?()
    assert is_nil(Monitoring.get_optional_provider())
    assert_raise ArgumentError, n["error"], &Monitoring.provider!/0
    db = Bond.fetch!("database")
    Bond.unbond("database")
    Bond.unbond("cache")

    checks = [
      Monitoring.create_database_check(),
      Monitoring.create_cache_check(),
      Monitoring.create_bond_check("cache")
    ]

    missing = Enum.map(checks, &check/1)
    Bond.bond("database", db)
    Cache.set_provider(Cache.Memory, start_supervised!({Cache.Memory, cleanup_interval: 0}))
    url = n["url"]

    live =
      Enum.map(
        checks ++
          [
            Monitoring.create_http_check(url),
            Monitoring.create_http_check(url <> "/error"),
            Monitoring.create_http_check(url <> "/error",
              expected_status: 503,
              name: "custom",
              category: "test"
            ),
            Monitoring.create_http_check(url <> "/slow", timeout_ms: 5),
            Monitoring.create_http_check(url <> "/slow", degraded_threshold_ms: 1)
          ],
        &check/1
      )

    assert Cache.get("__molecule_health_check__") == :miss
    assert Enum.map(json(missing ++ live), &normalize/1) == Enum.map(n["checks"], &normalize/1)
  end

  defp report do
    row = Monitoring.run_all()
    assert row == Monitoring.get_latest()
    json(row)
  end

  defp summary(row) do
    assert {:ok, _, 0} = DateTime.from_iso8601(row["timestamp"])

    checks =
      for {name, c} <- row["checks"], into: %{} do
        assert {:ok, _, 0} = DateTime.from_iso8601(c["checkedAt"])
        assert Map.has_key?(c, "latencyMs")
        {name, normalize(Map.delete(c, "checkedAt"))}
      end

    {row["status"], checks}
  end

  test "published concurrent monitoring, timeout, transitions and recovery logs", %{npm: n} do
    pid = start_supervised!({Default, check_timeout_ms: 50})
    Monitoring.set_provider({Default, pid})
    assert Monitoring.has_provider?()
    assert Monitoring.provider!() == {Default, pid}
    assert is_nil(Monitoring.get_latest())
    parent = self()
    Bond.bond("logger", fn level, [msg] -> send(parent, {:log, [to_string(level), msg]}) end)
    empty = report()
    add = fn name, fun -> Default.register(pid, Monitoring.create_custom_check(name, fun)) end
    healthy = fn -> %{status: "operational"} end
    add.("alpha", healthy)
    add.("beta", fn -> raise "offline" end)
    add.("gamma", fn -> Process.sleep(:infinity) end)
    add.("alpha", fn -> %{status: "degraded", latencyMs: 73} end)
    assert Default.get_registered_checks(pid) == n["registered"]
    failed = report()
    repeated = report()
    assert Enum.map(~w(beta gamma gamma), &Default.deregister(pid, &1)) == n["deleted"]
    degraded = report()
    add.("alpha", healthy)

    assert Enum.map([empty, failed, repeated, degraded, report()], &summary/1) ==
             Enum.map(n["reports"], &summary/1)

    for msg <- n["logs"], do: assert_received({:log, ^msg})
    refute_received {:log, _}
  end
end
