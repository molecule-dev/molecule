defmodule Molecule.WindowTest do
  use ExUnit.Case
  alias Molecule.{RateLimit, Bond, Validation}

  test "main route limits, bucket overrides and RFC 9562 UUIDs" do
    fixture =
      File.read!(Application.app_dir(:molecule_core, "priv/contract.json")) |> Jason.decode!()

    assert length(fixture["validation"]["uuid"]) >= 24

    for row <- fixture["validation"]["uuid"],
        do: assert(Validation.uuid?(row["input"]) == row["expected"])

    previous = Bond.get("rate-limit")

    on_exit(fn ->
      if previous, do: Bond.bond("rate-limit", previous), else: Bond.unbond("rate-limit")
    end)

    RateLimit.set_provider({RateLimit.Memory, start_supervised!(RateLimit.Memory)})
    key = "resource:notes:actor:ada"
    start = System.system_time(:second)
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/windows.mjs", __DIR__)])
    %{"rows" => rows, "balance" => balance} = Jason.decode!(raw)

    opts = [
      [window_ms: 120_000, max: 5, cost: 2],
      [cost: 2],
      [max: 2, window_ms: 90000],
      [cost: 1],
      []
    ]

    assert length(rows) == length(opts)

    for {expected, limits} <- Enum.zip(rows, opts) do
      conn = Molecule.Resource.Route.rate_limit(Plug.Test.conn(:get, "/"), "notes", "ada", limits)
      assert (conn.status || 200) == expected["status"]

      for header <- ~w(RateLimit-Limit RateLimit-Remaining Retry-After) do
        assert List.first(Plug.Conn.get_resp_header(conn, String.downcase(header))) ==
                 expected[header]
      end

      [reset] = Plug.Conn.get_resp_header(conn, "ratelimit-reset")
      window = if limits[:max] == 2, do: 90, else: 120

      for stamp <- [reset, expected["RateLimit-Reset"]],
          do:
            assert(
              (String.to_integer(stamp) - window) in start..(System.system_time(:second) + 1)
            )

      if conn.status == 429, do: assert(Jason.decode!(conn.resp_body) == expected["body"])
      assert RateLimit.get_remaining(key) == expected["balance"]
      assert RateLimit.check(key).total == expected["total"]
    end

    RateLimit.refund(key, 2)
    assert RateLimit.get_remaining(key) == balance
  end
end
