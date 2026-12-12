defmodule Molecule.VaultTest do
  use ExUnit.Case
  alias Molecule.Secrets.Vault
  @a "ELIXIR_VAULT_FIXTURE_A"
  @b "ELIXIR_VAULT_FIXTURE_B"
  setup do
    old = Map.new([@a, @b], &{&1, System.get_env(&1)})
    System.put_env(@a, "local")
    System.delete_env(@b)

    on_exit(fn ->
      for {k, v} <- old, do: if(v, do: System.put_env(k, v), else: System.delete_env(k))
    end)

    :ok
  end

  defp invoke(pid, row) do
    op =
      if row["op"] == "isAvailable",
        do: :available?,
        else: row["op"] |> Macro.underscore() |> String.to_existing_atom()

    case apply(Vault, op, [pid | row["args"]]) do
      :ok -> {:ok, nil}
      value -> {:ok, value}
    end
  rescue
    e in [ArgumentError, RuntimeError, Vault.AccessDenied] -> {:error, e.message}
  end

  test "published vault TTL, cached misses, stale fallback, writes, probes, denial and recovery" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/vault.mjs", __DIR__)])
    runs = Jason.decode!(raw)
    assert length(runs) == 3

    for %{"options" => o, "rows" => rows} <- runs do
      System.delete_env(@b)
      assert length(rows) == 26

      plug = fn conn ->
        row = Process.get(:expected)
        {:ok, body, conn} = Plug.Conn.read_body(conn)
        data = if body != "", do: Jason.decode!(body)

        assert [
                 Plug.Conn.request_url(conn),
                 conn.method,
                 hd(Plug.Conn.get_req_header(conn, "authorization")),
                 hd(Plug.Conn.get_req_header(conn, "x-molecule-app-id")),
                 data
               ] == row["request"]

        send(self(), :called)
        Plug.Conn.send_resp(conn, row["status"], row["raw"])
      end

      opts = [
        token: "fixture",
        app_id: "sample",
        vault_url: "https://example.test/fixture",
        cache_ttl: o["cacheTtl"],
        stale_while_error: Map.get(o, "staleWhileError", true),
        plug: plug
      ]

      pid = start_supervised!({Vault, opts}, id: make_ref())

      for row <- rows do
        Process.put(:expected, row)
        expected = if row["error"], do: {:error, row["error"]}, else: {:ok, row["value"]}
        assert invoke(pid, row) == expected
        assert System.get_env(@b) == row["state"]
        if row["request"], do: assert_received(:called), else: refute_received(:called)
      end
    end
  end

  test "a denied concurrent probe invalidates in-flight reads and prevents stale fallback" do
    parent = self()

    plug = fn conn ->
      if conn.query_string == "" do
        Plug.Conn.send_resp(conn, 403, "{}")
      else
        send(parent, {:reading, self()})

        receive do
          :release -> Plug.Conn.send_resp(conn, 200, Jason.encode!(%{@a => "revoked"}))
        after
          3000 -> raise "timeout"
        end
      end
    end

    pid =
      start_supervised!({Vault, token: "fixture", vault_url: "https://example.test", plug: plug})

    read =
      Task.async(fn ->
        assert_raise Vault.AccessDenied, "Molecule vault error: 403", fn -> Vault.get(pid, @a) end
      end)

    assert_receive {:reading, worker}, 1000
    refute Vault.available?(pid)
    send(worker, :release)
    assert %Vault.AccessDenied{} = Task.await(read)
    assert Agent.get(pid, & &1.cache) == %{}
  end
end
