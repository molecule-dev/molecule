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
  end
end
