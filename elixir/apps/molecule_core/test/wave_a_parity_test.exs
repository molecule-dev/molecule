defmodule Molecule.WaveAParityTest do
  use ExUnit.Case
  alias Molecule.Analytics.{Mixpanel, PostHog}
  alias Molecule.Cache.Memcached

  alias Molecule.Database.{
    Dialects,
    EctoPool,
    MySQL,
    PostgreSQL,
    SQLite,
    SQLStore,
    UnsupportedSqlFeatureError
  }

  alias Molecule.Email.Sendmail
  alias Molecule.Lifecycle.{OTP, Shutdown}
  alias Molecule.Weather.OpenWeather

  test "PostHog retries 503 with backoff, honors api_key opt and ignores empty env vars" do
    old_host = System.get_env("POSTHOG_HOST")
    old_group = System.get_env("POSTHOG_GROUP_TYPE")
    System.put_env("POSTHOG_HOST", "")
    System.put_env("POSTHOG_GROUP_TYPE", "")

    on_exit(fn ->
      if old_host,
        do: System.put_env("POSTHOG_HOST", old_host),
        else: System.delete_env("POSTHOG_HOST")

      if old_group,
        do: System.put_env("POSTHOG_GROUP_TYPE", old_group),
        else: System.delete_env("POSTHOG_GROUP_TYPE")
    end)

    attempts = :counters.new(1, [])

    plug = fn conn ->
      n = :counters.get(attempts, 1) + 1
      :counters.put(attempts, 1, n)

      if n < 3 do
        Plug.Conn.send_resp(conn, 503, "busy")
      else
        Req.Test.json(conn, %{"status" => 1})
      end
    end

    pid =
      start_supervised!(
        {PostHog,
         api_key: "ph_key",
         host: "http://local.test",
         flush_at: 10,
         flush_interval: 0,
         retry_delay: 0,
         plug: plug},
        id: :ph_retry_test
      )

    assert :ok = PostHog.track(pid, %{name: "retry_event", userId: "u1"})
    assert :ok = PostHog.flush(pid)
    assert :counters.get(attempts, 1) == 3

    # Mixpanel accepts string ISO timestamp and strips trailing slash on host
    mp_plug = fn conn ->
      assert conn.request_path == "/track"
      send(self(), :mp_ok)
      Req.Test.json(conn, 1)
    end

    assert :ok =
             Mixpanel.track(
               [token: "mp_tok", host: "http://local.test/", plug: mp_plug],
               %{name: "ev", userId: "u1", timestamp: "2026-01-02T03:04:05Z"}
             )

    assert_received :mp_ok
  end

  test "Memcached preserves literal newlines, caches version for 30s and supports multi-get" do
    {:ok, listen} =
      :gen_tcp.listen(0, [
        :binary,
        packet: :line,
        active: false,
        reuseaddr: true,
        ip: {127, 0, 0, 1}
      ])

    {:ok, port} = :inet.port(listen)
    store = Agent.start_link(fn -> %{data: %{}, ver_gets: 0} end) |> elem(1)

    Task.start_link(fn ->
      mem_accept(listen, store)
    end)

    pid =
      start_supervised!(
        {Memcached, host: "127.0.0.1", port: port, key_prefix: "t:", version_ttl_ms: 30_000},
        id: :mc_stub
      )

    val = "line1\nline2\r\nline3"
    assert :ok = Memcached.set(pid, "nl", val)
    assert {:ok, ^val} = Memcached.get(pid, "nl")
    assert :ok = Memcached.set(pid, "k2", %{"a" => 1})
    assert Memcached.get_many(pid, ["nl", "k2", "missing"]) == %{"nl" => val, "k2" => %{"a" => 1}}
    # Version key was read at most once across all 4 operations due to 30s cache
    assert Agent.get(store, & &1.ver_gets) == 1
    Memcached.close(pid)
    :gen_tcp.close(listen)
  end

  defp mem_accept(listen, store) do
    case :gen_tcp.accept(listen) do
      {:ok, sock} ->
        Task.start(fn -> mem_loop(sock, store) end)
        mem_accept(listen, store)

      _ ->
        :ok
    end
  end

  defp mem_loop(sock, store) do
    case :gen_tcp.recv(sock, 0, 5000) do
      {:ok, line} ->
        parts = line |> String.trim_trailing("\r\n") |> String.split(" ")

        case parts do
          [cmd, key, _flags, _ttl, len_s] when cmd in ["set", "add"] ->
            len = String.to_integer(len_s)
            :inet.setopts(sock, packet: :raw)
            {:ok, payload} = :gen_tcp.recv(sock, len + 2, 5000)
            :inet.setopts(sock, packet: :line)
            <<value::binary-size(len), "\r\n">> = payload

            reply =
              if cmd == "add" and Agent.get(store, &Map.has_key?(&1.data, key)) do
                "NOT_STORED\r\n"
              else
                Agent.update(store, &put_in(&1, [:data, key], value))
                "STORED\r\n"
              end

            :gen_tcp.send(sock, reply)
            mem_loop(sock, store)

          ["delete", key] ->
            existed =
              Agent.get_and_update(store, fn s ->
                {Map.has_key?(s.data, key), update_in(s.data, &Map.delete(&1, key))}
              end)

            :gen_tcp.send(sock, if(existed, do: "DELETED\r\n", else: "NOT_FOUND\r\n"))
            mem_loop(sock, store)

          ["get" | keys] ->
            resp =
              Enum.map_join(keys, "", fn k ->
                if String.ends_with?(k, "__version__") do
                  Agent.update(store, &%{&1 | ver_gets: &1.ver_gets + 1})
                end

                case Agent.get(store, &Map.get(&1.data, k)) do
                  nil -> ""
                  v -> "VALUE #{k} 0 #{byte_size(v)}\r\n#{v}\r\n"
                end
              end)

            :gen_tcp.send(sock, resp <> "END\r\n")
            mem_loop(sock, store)

          ["version"] ->
            :gen_tcp.send(sock, "VERSION 1.6.0\r\n")
            mem_loop(sock, store)

          _ ->
            :gen_tcp.send(sock, "END\r\n")
            mem_loop(sock, store)
        end

      _ ->
        :gen_tcp.close(sock)
    end
  end

  @tag :tmp_dir
  test "Database dialects handle quoted placeholders, SSL derivation, DDL translation, file migrations and guards",
       %{tmp_dir: tmp} do
    # Quoted ? preserved when rewriting to PostgreSQL $N
    assert Dialects.qmarks_to_dollars(
             "SELECT 'why?' AS q, \"col?\" FROM t WHERE a = ? AND b = ? -- ?"
           ) ==
             "SELECT 'why?' AS q, \"col?\" FROM t WHERE a = $1 AND b = $2 -- ?"

    # Positional $N reordering & strict out-of-range check
    assert {"SELECT ? + ? -- $3", ["b", "a"]} =
             Dialects.convert_placeholders("SELECT $2 + $1 -- $3", ["a", "b"], dialect: :sqlite)

    assert_raise ArgumentError, fn ->
      Dialects.convert_placeholders("SELECT $3", ["a"], dialect: :mysql)
    end

    # SSL derivation & capabilities
    assert Dialects.derive_pg_ssl("postgres://user:pw@localhost:5432/db") == false

    assert Dialects.derive_pg_ssl("postgres://user:pw@db.prod.example.com:5432/db") == [
             verify: :verify_peer
           ]

    assert Dialects.derive_pg_ssl(
             "postgres://user:pw@db.prod.example.com:5432/db?sslmode=no-verify"
           ) == [verify: :verify_none]

    assert MapSet.member?(Dialects.sql_capabilities(PostgreSQL), "unique-partial-index")
    refute MapSet.member?(Dialects.sql_capabilities(MySQL), "unique-partial-index")
    assert %{total: _} = EctoPool.stats(SQLite)

    # MySQL DDL translator refuses unique partial index
    assert_raise UnsupportedSqlFeatureError, fn ->
      Dialects.translate_ddl_to_mysql(
        ~s{CREATE UNIQUE INDEX idx_u ON "items" ("email") WHERE "deleted_at" IS NULL;}
      )
    end

    # File-based SQLite migrator idempotency with _molecule_migrations ledger
    table = "mig_" <> String.replace(Ecto.UUID.generate(), "-", "")

    File.write!(
      Path.join(tmp, "001_init.sql"),
      ~s{CREATE TABLE "#{table}" ("id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now());}
    )

    migrator = Dialects.create_migrator(:sqlite, SQLite, namespace: "test_ns_" <> table)
    assert ["001_init.sql"] = migrator.(tmp, nil).()
    assert [] = migrator.(tmp, nil).()

    # SQLStore tolerates non-numeric limit/offset without crashing
    assert [] ==
             SQLStore.find_many(SQLite, table, %{"limit" => "not-a-number", "offset" => "bad"})

    # EctoPool refuses standalone BEGIN outside transaction
    assert_raise ArgumentError, ~r/with_transaction/, fn ->
      EctoPool.query(SQLite, "BEGIN", [])
    end
  end

  test "Lifecycle supports event-driven drain waiters, async warmup and graceful shutdown orchestrator" do
    server = start_supervised!({OTP, consecutive_passes: 1}, id: :lc_wave_a)
    release = OTP.begin_request(server)

    waiter = Task.async(fn -> OTP.wait_for_requests_to_drain(server, 2000) end)
    Process.sleep(15)
    release.()
    assert Task.await(waiter, 1000) == true

    # Flip wait & consistency checks
    assert Shutdown.derived_flip_wait_ms(%{interval_ms: 10_000, timeout_ms: 2_000}) == 34_000

    assert is_binary(
             Shutdown.check_healthcheck_consistency(%{
               declaration: %{interval_ms: 10_000, timeout_ms: 2_000},
               flip_wait_ms: 5_000
             })
           )

    assert is_nil(
             Shutdown.check_healthcheck_consistency(%{
               declaration: %{interval_ms: 10_000, timeout_ms: 2_000},
               flip_wait_ms: 34_000
             })
           )

    parent = self()

    handle =
      Shutdown.install_graceful_shutdown(
        provider: {OTP, server},
        flip_wait_ms: 0,
        drain_timeout_ms: 50,
        server: %{
          close_idle_connections: fn -> send(parent, :close_idle) end,
          close: fn -> send(parent, :close_server) end
        },
        exit: fn code -> send(parent, {:exit, code}) end
      )

    handle.stop.("SIGTERM")
    assert_received :close_idle
    assert_received :close_server
    assert_received {:exit, 0}

    # Double signal exits 1 immediately
    handle.stop.("SIGINT")
    assert_received {:exit, 1}
    handle.uninstall.()
  end

  @tag :tmp_dir
  test "Sendmail reports signal termination and OpenWeather redacts API keys", %{tmp_dir: tmp} do
    killer = Path.join(tmp, "kill-self")
    File.write!(killer, "#!/bin/sh\nkill -9 $$\n")
    File.chmod!(killer, 0o700)

    assert {:error, %Sendmail.Error{message: msg}} =
             Sendmail.deliver([path: killer], %{
               from: "a@example.test",
               to: "b@example.test",
               subject: "hi",
               text: "body"
             })

    assert msg =~ "SIGKILL"

    plug = fn _conn -> raise "upstream failed for appid=super_secret_owm_key" end

    err =
      assert_raise RuntimeError, fn ->
        OpenWeather.get_current([api_key: "super_secret_owm_key", plug: plug], %{
          "lat" => 1,
          "lon" => 2
        })
      end

    refute String.contains?(err.message, "super_secret_owm_key")
  end
end
