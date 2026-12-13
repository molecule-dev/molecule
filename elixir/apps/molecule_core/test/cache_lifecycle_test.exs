defmodule Molecule.CacheLifecycleTest do
  use ExUnit.Case
  alias Molecule.Cache.{Redis, Memcached, Ketama}
  alias Molecule.Lifecycle
  @moduletag :live
  setup do
    vars = %{"REDIS_URL" => "redis://127.0.0.1:6379", "MEMCACHED_SERVERS" => "127.0.0.1:11211"}
    old = Map.new(vars, fn {name, _} -> {name, System.get_env(name)} end)
    System.put_env(vars)

    on_exit(fn ->
      for {k, v} <- old, do: if(v, do: System.put_env(k, v), else: System.delete_env(k))
      Redis.close_default_provider()
      Memcached.close_default_provider()
    end)
  end

  for {name, module} <- [{"redis", Redis}, {"memcached", Memcached}] do
    @module module
    @name name
    test "live #{@name} lazy connection, readiness and shutdown agree with npm" do
      {raw, 0} =
        System.cmd("node", [Path.expand("../../../reference/cache-lifecycle.mjs", __DIR__), @name])

      ref = Jason.decode!(raw)
      assert {@module, :default} = @module.default_provider()
      cancel = @module.register_lifecycle()
      on_exit(cancel)
      items = Agent.get(Lifecycle, & &1)
      [{_, :readiness, ready, _}, {_, :shutdown, stop, _}] = Enum.take(items, -2)

      assert %{
               "name" => ready.name,
               "description" => ready.description,
               "critical" => ready.critical,
               "timeoutMs" => ready.timeout_ms
             } == ref["hooks"]["ready"]

      assert %{"name" => stop.name, "order" => stop.order, "timeoutMs" => stop.timeout_ms} ==
               ref["hooks"]["shutdown"]

      observed =
        for f <- [
              fn -> :ok end,
              stop.run,
              ready.check,
              stop.run,
              fn -> @module.ping(:default) end,
              fn -> @module.close_default_provider() end
            ] do
          assert f.() == :ok
          @module.default_provider_created?()
        end

      assert observed == ref["created"]
      assert :ok = cancel.()
      assert :ok = cancel.()

      if @name == "memcached" do
        ring = Ketama.new(ref["servers"])
        assert map_size(ref["routes"]) == 256

        for {key, expected} <- ref["routes"] do
          {host, port} = Ketama.select(ring, key)
          assert "#{host}:#{port}" == expected
        end
      end
    end
  end

  test "explicit targets beat environment URLs and raw Redis clients use the selected database" do
    assert Memcached.servers([]) == ["127.0.0.1:11211"]
    assert Memcached.servers(host: "different", port: 1234) == ["different:1234"]
    assert Redis.target([]) == "redis://127.0.0.1:6379"
    assert Redis.target(host: "different", port: 1234, db: 4)[:database] == 4
    {:ok, client} = Redis.create_client(host: "127.0.0.1", db: 1)
    key = "raw-" <> Ecto.UUID.generate()

    try do
      assert "OK" = Redix.command!(client, ["SET", key, "value", "EX", "60"])
      assert "value" = Redix.command!(client, ["GET", key])
      assert "OK" = Redix.command!(client, ["SELECT", 0])
      assert nil == Redix.command!(client, ["GET", key])
    after
      Redix.stop(client)
    end
  end
end

defmodule Molecule.CacheResilienceTest do
  use ExUnit.Case
  alias Molecule.Cache.{Redis, Memcached}
  @moduletag :live
  test "live Redis and Memcached TTL and cache misses during an outage" do
    {:ok, socket} = :gen_tcp.listen(0, [:binary, active: false, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(socket)
    :ok = :gen_tcp.close(socket)

    for {mod, live} <- [{Redis, 6379}, {Memcached, 11211}] do
      opts = [port: port, host: "127.0.0.1", command_timeout: 250, max_retries_per_request: 1]
      offline = start_supervised!({mod, opts}, id: make_ref())
      assert mod.get(offline, "absent") == :miss
      refute mod.has?(offline, "absent")
      assert mod.get_many(offline, ["absent"]) == %{}

      assert_raise if(mod == Redis, do: Redix.ConnectionError, else: RuntimeError), fn ->
        mod.ping(offline)
      end

      mod.close(offline)
      server = start_supervised!({mod, [host: "127.0.0.1", port: live]}, id: make_ref())
      key = Ecto.UUID.generate()
      :ok = mod.set(server, key, "expires", ttl: 1)
      assert {:ok, "expires"} = mod.get(server, key)
      Process.sleep(1200)
      assert :miss = mod.get(server, key)
    end
  end
end

defmodule Molecule.CacheClusterTest do
  use ExUnit.Case
  alias Molecule.Cache.Memcached
  @moduletag :live
  test "two live Memcached nodes share version, tags and key routing with npm" do
    prefix = Ecto.UUID.generate() <> ":"

    server =
      start_supervised!(
        {Memcached, servers: ["127.0.0.1:11211", "127.0.0.1:11212"], key_prefix: prefix}
      )

    expected =
      for i <- 0..47, into: %{} do
        key = "k#{i}"
        tags = if rem(i, 2) == 0, do: ["even"], else: ["odd"]
        assert :ok = Memcached.set(server, key, i, ttl: 60, tags: tags)
        {key, i}
      end

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/cache-cluster.mjs", __DIR__), prefix])

    ref = Jason.decode!(raw)
    assert ref["before"] == expected
    assert ref["after"] == Map.reject(expected, fn {_, n} -> rem(n, 2) == 0 end)
    keys = Map.keys(expected)

    assert Memcached.get_many(server, keys) ==
             Map.new(keys, &{&1, %{"from" => "npm", "key" => &1}})

    assert :ok = Memcached.invalidate_tag(server, "both")
    assert Memcached.get_many(server, keys) == %{}
    assert :ok = Memcached.clear(server)
  end
end
