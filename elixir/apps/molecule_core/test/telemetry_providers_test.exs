defmodule Molecule.TelemetryProvidersTest do
  use ExUnit.Case
  alias Molecule.Analytics.{PostHog, Mixpanel}

  defp reference do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/telemetry.mjs", __DIR__)])
    Jason.decode!(raw)
  end

  defp invoke(provider, opts, [op | args]) do
    args =
      case args do
        [event] when is_map(event) ->
          [
            Map.new(event, fn
              {"timestamp", v} ->
                {:ok, time, 0} = DateTime.from_iso8601(v)
                {:timestamp, time}

              {k, v} ->
                {String.to_existing_atom(k), v}
            end)
          ]

        [id] when is_binary(id) ->
          [id, nil]

        _ ->
          args
      end

    assert apply(provider, String.to_existing_atom(op), [opts | args]) == :ok
  end

  test "published Mixpanel identities, event properties, page views and group traits" do
    ref = reference()
    assert length(ref["inputs"]) == 9
    assert length(ref["logs"]) == 10

    for {input, row} <- Enum.zip(ref["inputs"], Enum.take(ref["logs"], 9)) do
      plug = fn conn ->
        assert conn.method == "POST"
        assert conn.host == "local.test"
        assert conn.request_path == row["path"]
        {:ok, bytes, conn} = Plug.Conn.read_body(conn)
        [body] = Jason.decode!(bytes)
        expect = Jason.decode!(row["body"])

        if row["path"] == "/track" do
          assert expect["properties"]["mp_lib"] == "node"
          assert is_binary(expect["properties"]["$lib_version"])
          assert body["properties"]["mp_lib"] == "elixir"

          assert body ==
                   update_in(
                     expect,
                     ["properties"],
                     &(&1 |> Map.delete("$lib_version") |> Map.put("mp_lib", "elixir"))
                   )
        else
          assert body == expect
        end

        send(self(), :called)
        Req.Test.json(conn, 1)
      end

      invoke(
        Mixpanel,
        [token: "fixture", group_type: "team", host: "local.test", plug: plug],
        input
      )

      assert_received :called
    end

    assert Mixpanel.flush([]) == :ok
    assert Mixpanel.track([token: ""], %{name: "disabled"}) == :ok
  end

  defp headers(socket, acc) do
    case :gen_tcp.recv(socket, 0, 5000) do
      {:ok, :http_eoh} ->
        acc

      {:ok, {:http_header, _, key, _, value}} ->
        headers(socket, Map.put(acc, String.downcase(to_string(key)), value))
    end
  end

  defp accept(listener, parent) do
    case :gen_tcp.accept(listener) do
      {:ok, socket} ->
        {:ok, {:http_request, :POST, {:abs_path, "/batch/"}, _}} = :gen_tcp.recv(socket, 0, 5000)
        headers = headers(socket, %{})
        assert headers["content-encoding"] == "gzip"
        :ok = :inet.setopts(socket, packet: :raw)
        {:ok, bytes} = :gen_tcp.recv(socket, String.to_integer(headers["content-length"]), 5000)
        body = bytes |> :zlib.gunzip() |> Jason.decode!()
        assert body["api_key"] == "fixture"
        assert {:ok, _, 0} = DateTime.from_iso8601(body["sent_at"])
        send(parent, {:batch, body["batch"]})

        :ok =
          :gen_tcp.send(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
          )

        :gen_tcp.close(socket)
        accept(listener, parent)

      {:error, :closed} ->
        :ok
    end
  end

  defp start(opts) do
    parent = self()

    {:ok, listener} =
      :gen_tcp.listen(0, [:binary, packet: :http_bin, active: false, ip: {127, 0, 0, 1}])

    {:ok, port} = :inet.port(listener)
    Task.start_link(fn -> accept(listener, parent) end)

    start_supervised!(
      {PostHog, [token: "fixture", host: "http://127.0.0.1:#{port}", group_type: "team"] ++ opts},
      id: make_ref()
    )
  end

  test "published PostHog batched identity, capture, group, page, reset and explicit flush" do
    ref = reference()
    assert %{"path" => "/batch/", "method" => "POST", "body" => raw} = List.last(ref["logs"])
    expected = Jason.decode!(raw)
    assert expected["api_key"] == "fixture"
    assert length(expected["batch"]) == 9
    pid = start([])
    for input <- ref["inputs"], do: invoke(PostHog, pid, input)
    assert PostHog.reset(pid) == :ok
    refute_received {:batch, _}
    assert PostHog.flush(pid) == :ok
    assert_received {:batch, events}
    assert length(events) == 9

    for {event, row} <- Enum.zip(events, expected["batch"]) do
      for item <- [event, row] do
        assert {:ok, _} = Ecto.UUID.cast(item["uuid"])
        assert {:ok, _, 0} = DateTime.from_iso8601(item["timestamp"])
      end

      if row["event"] == "hit", do: assert(event["timestamp"] == row["timestamp"])
      assert row["properties"]["$lib"] == "posthog-node"
      assert is_binary(row["properties"]["$lib_version"])

      normalized =
        update_in(
          row,
          ["properties"],
          &(&1 |> Map.delete("$lib_version") |> Map.put("$lib", "molecule-elixir"))
        )

      assert Map.drop(event, ["uuid", "timestamp"]) == Map.drop(normalized, ["uuid", "timestamp"])
    end
  end

  test "PostHog flushes by count and timer and drains pending events on shutdown" do
    pid = start(flush_at: 2, flush_interval: 0)
    assert :ok = PostHog.track(pid, %{name: "one"})
    assert :ok = PostHog.track(pid, %{name: "two"})
    assert_receive {:batch, [%{"event" => "one"}, %{"event" => "two"}]}, 2000
    assert :ok = PostHog.track(pid, %{name: "three"})
    assert :ok = PostHog.shutdown(pid)
    assert_received {:batch, [%{"event" => "three"}]}
    timer = start(flush_interval: 10)
    assert :ok = PostHog.track(timer, %{name: "four"})
    assert_receive {:batch, [%{"event" => "four"}]}, 2000
  end
end
