defmodule Molecule.RateLimitTest do
  use ExUnit.Case
  alias Molecule.{RateLimit, Bond}
  import Plug.Conn

  defp ref(kind, key, phase) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/limits.mjs", __DIR__), kind, key, phase])

    Jason.decode!(raw)
  end

  defp json(v), do: Jason.decode!(Jason.encode!(v))

  defp project(row, start) do
    assert DateTime.to_unix(row.resetAt, :millisecond) in (start + 60000)..(System.system_time(
                                                                              :millisecond
                                                                            ) + 60000)

    Map.delete(row, :resetAt)
  end

  setup do
    old = Bond.get("rate-limit")
    Bond.unbond("rate-limit")
    on_exit(fn -> if old, do: Bond.bond("rate-limit", old), else: Bond.unbond("rate-limit") end)
  end

  for {kind, mod, opts} <- [
        {"memory", RateLimit.Memory, []},
        {"redis", RateLimit.Redis, [url: "redis://127.0.0.1:6379"]}
      ] do
    @kind kind
    @mod mod
    @opts opts
    if kind == "redis", do: @tag(:live)

    test "published #{@kind} cost, refund, reset, override limits and Plug response contracts" do
      key = "test-" <> Ecto.UUID.generate()
      n = ref(@kind, key, "start")
      refute RateLimit.has_provider?()
      assert_raise ArgumentError, n["missing"], &RateLimit.provider!/0
      pid = start_supervised!({@mod, @opts})
      RateLimit.set_provider({@mod, pid})
      assert RateLimit.has_provider?()
      RateLimit.configure(max: 4, window_ms: 60000, key_prefix: "contract")

      if @kind == "redis" do
        assert RateLimit.get_remaining(key) == 2
        RateLimit.refund(key)
        assert ref(@kind, key, "verify")["remaining"] == 3
      end

      now = System.system_time(:millisecond)

      initial = [
        project(RateLimit.check(key), now),
        project(RateLimit.consume(key, 3), now),
        project(RateLimit.consume(key, 2), now),
        RateLimit.get_remaining(key)
      ]

      RateLimit.refund(key, 1)
      next = [project(RateLimit.consume(key, 2), now), project(RateLimit.check(key), now)]
      RateLimit.reset(key)
      last = [project(RateLimit.consume(key, 1, max: 0), now), RateLimit.get_remaining(key)]
      assert json(initial ++ next ++ last) == n["rows"]

      ops = [
        fn -> RateLimit.configure(max: -1) end,
        fn -> RateLimit.consume(key, 0) end,
        fn -> RateLimit.consume(key, 1.5) end,
        fn -> RateLimit.refund(key, 1.2) end,
        fn -> RateLimit.consume(key, 1, window_ms: 0) end
      ]

      ops =
        if @kind == "redis",
          do: ops ++ [fn -> RateLimit.consume(key, 1001, max: 1200) end],
          else: ops

      assert Enum.map(ops, fn op -> assert_raise(ArgumentError, op).message end) == n["errors"]

      rows =
        for status <- [200, 401, 404, 200] do
          c =
            RateLimit.call(Plug.Test.conn(:get, "/"),
              max: 2,
              window_ms: 60000,
              key_prefix: "web:",
              key: key,
              skip_successful_requests: true
            )

          conn = if c.halted, do: c, else: send_resp(c, status, "")

          assert String.to_integer(hd(get_resp_header(conn, "ratelimit-reset"))) >=
                   ceil((now + 60000) / 1000)

          headers =
            Map.new(conn.resp_headers)
            |> Map.take(~w(ratelimit-limit ratelimit-remaining retry-after))

          [conn.status, headers, if(c.halted, do: Jason.decode!(c.resp_body))]
        end

      assert rows == n["http"]
      RateLimit.reset("web:" <> key)

      results =
        1..32
        |> Task.async_stream(fn _ -> RateLimit.consume(key).allowed end, max_concurrency: 16)
        |> Enum.frequencies()

      assert results == %{{:ok, true} => 4, {:ok, false} => 28}
      RateLimit.reset(key)
    end
  end

  @tag :live
  test "published Redis failure policies when the backing key has the wrong type" do
    url = "redis://127.0.0.1:6379"
    {:ok, pid} = Redix.start_link(url)
    key = Ecto.UUID.generate()
    full = "rl:contract:" <> key

    try do
      assert "OK" = Redix.command!(pid, ["SET", full, "invalid", "EX", 60])
      rows = ref("redis", key, "failure")
      assert length(rows) == 2

      for [mode, result, left] <- rows do
        server =
          start_supervised!(
            Supervisor.child_spec({RateLimit.Redis, url: url, fail_mode: mode}, id: mode)
          )

        RateLimit.set_provider({RateLimit.Redis, server})
        RateLimit.configure(max: 4, window_ms: 60000, key_prefix: "contract")
        assert json(Map.delete(RateLimit.consume(key, 2), :resetAt)) == result
        assert RateLimit.get_remaining(key) == left
      end
    after
      Redix.command!(pid, ["DEL", full])
      Redix.stop(pid)
    end
  end
end
