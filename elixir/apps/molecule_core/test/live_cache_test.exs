defmodule Molecule.LiveCacheTest do
  use ExUnit.Case
  alias Molecule.Cache
  @moduletag :live

  for {provider, name, opts} <- [
        {Cache.Redis, "redis", [url: "redis://127.0.0.1:6379"]},
        {Cache.Memcached, "memcached", []}
      ] do
    @provider provider
    @name name
    @opts opts
    test "live #{@name} interchanges JSON with the published provider" do
      server = start_supervised!({@provider, @opts})
      Cache.set_provider(@provider, server)
      on_exit(fn -> Molecule.Bond.unbond("cache") end)
      key = "exunit-" <> Base.url_encode64(:crypto.strong_rand_bytes(16))
      assert Cache.get(key) == :miss
      value = %{"from" => "Elixir", "value" => ["é", nil, 42]}
      assert Cache.set(key, value, ttl: 60) == :ok
      assert Cache.has?(key)

      {json, 0} =
        System.cmd("node", [Path.expand("../../../reference/live-cache.mjs", __DIR__), @name, key])

      assert Jason.decode!(json) == value
      assert Cache.get(key) == {:ok, %{"from" => "npm", "value" => false}}
      assert Cache.delete(key)
      refute Cache.delete(key)
      refute Cache.has?(key)
    end

    test "live #{@name} exchanges tags, overwrite indexes, batches and scoped clears with npm" do
      prefix = "exunit-" <> Ecto.UUID.generate() <> ":"
      server = start_supervised!({@provider, Keyword.put(@opts, :key_prefix, prefix)})
      assert :ok = @provider.ping(server)

      assert :ok =
               @provider.set_many(server, [{"a", 1}, {"b", 2}], ttl: 60, tags: ["old", "shared"])

      assert :ok = @provider.set(server, "b", "kept", tags: ["safe"])
      assert @provider.get_many(server, []) == %{}
      assert @provider.get_many(server, ["a", "b", "absent"]) == %{"a" => 1, "b" => "kept"}
      script = Path.expand("../../../reference/cache-tags.mjs", __DIR__)
      {json, 0} = System.cmd("node", [script, @name, prefix, "tags"])

      assert Jason.decode!(json) == %{
               "before" => %{"a" => 1, "b" => "kept"},
               "after" => %{"b" => "kept"}
             }

      assert @provider.get_many(server, ~w(a b c d)) == %{"b" => "kept", "c" => 42, "d" => false}
      assert :ok = @provider.invalidate_tag(server, "shared")
      assert @provider.get_many(server, ~w(a b c d)) == %{"b" => "kept", "d" => false}
      assert @provider.get_or_set(server, "d", fn -> flunk("unexpected fallback") end) == false
      assert @provider.get_or_set(server, "e", fn -> 17 end) == 17
      assert @provider.delete_many(server, ~w(d d absent)) == 1
      {json, 0} = System.cmd("node", [script, @name, prefix, "clear"])
      assert Jason.decode!(json) == %{"before" => %{"b" => "kept", "e" => 17}, "after" => %{}}
      assert @provider.get_many(server, ~w(b e)) == %{}
      @provider.set(server, "a", 1)
      assert :ok = @provider.clear(server)
      refute @provider.has?(server, "a")
      assert :ok = @provider.close(server)
    end
  end
end
