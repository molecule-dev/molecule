defmodule Molecule.BreachTest do
  use ExUnit.Case
  alias Molecule.{Cache, Breach}

  test "prefix privacy, padding, cache keys, failure and suffix parsing match npm" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/breach.mjs", __DIR__)])
    ref = Jason.decode!(json)

    fixture =
      Application.app_dir(:molecule_core, "priv/contract.json") |> File.read!() |> Jason.decode!()

    assert length(fixture["breach"]) == length(ref["rows"])

    for {c, row} <- Enum.zip(fixture["breach"], ref["rows"]) do
      assert Breach.split(c["input"]) == {row["prefix"], row["suffix"]}
      assert row["prefix"] == c["prefix"]
      assert row["suffix"] == c["suffix"]
      assert Enum.map(c["cases"], &Breach.count(&1["body"], row["suffix"])) == row["counts"]
      assert row["counts"] == Enum.map(c["cases"], & &1["expected"])
    end

    first = hd(fixture["breach"])
    server = start_supervised!({Cache.Memory, cleanup_interval: 0})
    Cache.set_provider(Cache.Memory, server)
    on_exit(fn -> Molecule.Bond.unbond("cache") end)

    plug = fn conn ->
      send(
        self(),
        {:request, Plug.Conn.request_url(conn), Plug.Conn.get_req_header(conn, "user-agent"),
         Plug.Conn.get_req_header(conn, "add-padding")}
      )

      Plug.Conn.send_resp(conn, 200, hd(first["cases"])["body"])
    end

    results =
      for padding <- [true, true, false],
          do: Breach.check(first["input"], plug: plug, cache: Cache, padding: padding)

    assert results == ref["results"]

    for [req, write] <- Enum.chunk_every(ref["calls"], 2) do
      assert_receive {:request, url, [agent], padding}
      assert req["url"] == url
      assert req["headers"]["User-Agent"] == agent
      assert List.wrap(req["headers"]["Add-Padding"]) == padding
      assert Cache.has?(write["key"])
    end

    refute_received {:request, _, _, _}

    assert_raise RuntimeError, ref["error"], fn ->
      Breach.check(first["input"], plug: &Plug.Conn.send_resp(&1, 503, ""))
    end
  end
end
