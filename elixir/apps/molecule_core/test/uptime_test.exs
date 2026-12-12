defmodule Molecule.UptimeTest do
  use ExUnit.Case
  alias Molecule.{Uptime, Bond}
  def probe(_, input), do: %{"input" => input}

  test "published uptime validation, status precedence, public addresses and bond dispatch" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/uptime.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert Jason.decode!(Jason.encode!(Uptime.limits())) == ref["limits"]
    for [s, result] <- ref["inputs"], do: assert(Uptime.validate(s) == result)
    for [s, o, result] <- ref["verdicts"], do: assert(Uptime.status(o, s) == result)
    for [ip, public] <- ref["v4"], do: assert(Uptime.public_ipv4?(ip) == public)

    for [ip, bytes, public] <- ref["v6"] do
      assert Uptime.ipv6_bytes(ip) == bytes
      assert Uptime.public_ipv6?(ip) == public
    end

    for [ip, answer] <- ref["resolved"], do: assert(Uptime.resolve(ip) == answer)

    for [group, result] <- ref["groups"] do
      assert Uptime.dialable?(group) == result

      assert Uptime.resolve("example.test", fn _ -> group end) ==
               if(result, do: List.first(group))
    end

    old = Bond.get("uptime")
    on_exit(fn -> if old, do: Bond.bond("uptime", old), else: Bond.unbond("uptime") end)
    Bond.unbond("uptime")
    assert Uptime.has_provider?() == ref["has"]
    assert_raise ArgumentError, ref["error"], fn -> Uptime.provider!() end
    Uptime.set_provider({__MODULE__, []})
    assert Uptime.probe(ref["dispatch"]["input"]) == ref["dispatch"]
  end

  defp stable(m) do
    assert {:ok, _, 0} = DateTime.from_iso8601(m["checkedAt"])

    if Map.has_key?(m, "latencyMs"),
      do: assert(is_integer(m["latencyMs"]) and m["latencyMs"] >= 0)

    Map.drop(m, ["checkedAt", "latencyMs"])
  end

  test "published uptime fetch redirects, body caps, private target refusal and deadlines" do
    port =
      Port.open({:spawn_executable, System.find_executable("node")}, [
        :binary,
        :exit_status,
        {:line, 65536},
        {:args, [Path.expand("../../../reference/uptime-fetch.mjs", __DIR__)]}
      ])

    ref =
      receive do
        {^port, {:data, {:eol, line}}} -> Jason.decode!(line)
        {^port, {:exit_status, status}} -> flunk("fixture exited #{status}")
      after
        10000 -> flunk("fixture timed out")
      end

    assert stable(Uptime.Fetch.probe([], %{"url" => ref["url"]})) == stable(ref["refused"])
    assert length(ref["cases"]) == 10

    for [spec, expected] <- ref["cases"] do
      actual = Uptime.Fetch.probe([allow_private_targets: true], spec)
      assert Map.has_key?(expected, "latencyMs") == Map.has_key?(actual, "latencyMs")
      assert stable(actual) == stable(expected)
    end

    Port.close(port)
  end

  test "published hosted monitor schedule, history, removal, request shapes and service errors" do
    alias Molecule.Uptime.Hosted
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/uptime-hosted.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert Jason.decode!(Jason.encode!(Hosted.limits())) == ref["limits"]
    assert length(ref["rows"]) == 19

    for row <- ref["rows"] do
      plug = fn conn ->
        {:ok, body, conn} = Plug.Conn.read_body(conn)

        assert [
                 Plug.Conn.request_url(conn),
                 conn.method,
                 hd(Plug.Conn.get_req_header(conn, "authorization")),
                 Jason.decode!(body)
               ] == row["request"]

        send(self(), :called)
        Plug.Conn.send_resp(conn, row["status"], Jason.encode!(row["body"]))
      end

      opts = [api_key: "fixture", services_url: "https://example.test/services/", plug: plug]

      invoke = fn ->
        apply(Hosted, row["op"] |> Macro.underscore() |> String.to_existing_atom(), [
          opts | row["args"]
        ])
      end

      if row["error"] do
        e = assert_raise Molecule.Hosted.Error, invoke
        assert [e.status, e.error_key, e.message] == row["error"]
      else
        assert invoke.() == row["value"]
      end

      if row["request"], do: assert_received(:called), else: refute_received(:called)
    end
  end
end
