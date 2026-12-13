defmodule Molecule.CacheTest do
  use ExUnit.Case
  alias Molecule.Cache
  alias Molecule.Cache.Memory

  setup do
    on_exit(fn -> Molecule.Bond.unbond("cache") end)
    %{server: start_supervised!({Memory, max_size: 2, cleanup_interval: 0})}
  end

  test "published cache and memory provider operations agree", %{server: server} do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/cache.mjs", __DIR__)])
    missing = assert_raise ArgumentError, fn -> Cache.provider!() end
    initial = [Cache.has_provider?(), missing.message]
    Cache.set_provider(Memory, server)
    bound = [Cache.has_provider?(), Cache.provider!() == {Memory, server}]
    Memory.set_many(server, [{"a", 1}, {"b", 2}], tags: ["old"])
    Cache.set("a", 3, tags: ["new"])
    {:ok, value} = Cache.get("a")
    overwrite = [Cache.has?("b"), value]
    Cache.set("c", false)
    retained = Memory.get_many(server, ~w(a b c))
    Memory.invalidate_tag(server, "old")
    survives = Cache.has?("a")
    Memory.invalidate_tag(server, "new")

    after_tags = [
      Cache.has?("a"),
      Cache.get_or_set("c", fn -> flunk("unexpected miss") end),
      Cache.get_or_set("d", fn -> 44 end)
    ]

    deletes = [Memory.delete_many(server, ~w(c d c)), Cache.delete("d")]
    Cache.set("expired", 1, ttl: -1)
    expired = Cache.has?("expired")
    Cache.set("permanent", 2, ttl: 0)
    {:ok, permanent} = Cache.get("permanent")
    Memory.clear(server)

    assert initial ++
             bound ++
             overwrite ++
             [retained, survives] ++
             after_tags ++ deletes ++ [expired, permanent, Cache.has?("permanent")] ==
             :json.decode(json)

    Memory.close(server)
  end

  test "reads refresh LRU, membership checks do not and closing clears values", %{server: server} do
    Memory.set_many(server, [{"a", nil}, {"b", 2}])
    assert {:ok, nil} = Memory.get(server, "a")
    assert Memory.has?(server, "b")
    Memory.set(server, "c", 3)
    assert Memory.get_many(server, ~w(a b c)) == %{"a" => nil, "c" => 3}
    Memory.close(server)
    assert Memory.get_many(server, ~w(a b c)) == %{}
  end

  test "rebinding isolates processes and failed factories do not populate the cache", %{
    server: server
  } do
    Cache.set_provider(Memory, server)
    Cache.set("a", 1)
    second = start_supervised!({Memory, [default_ttl: -1]}, id: :second)
    Cache.set_provider(Memory, second)
    assert Cache.get("a") == :miss
    assert_raise RuntimeError, fn -> Cache.get_or_set("a", fn -> raise "unavailable" end) end
    refute Cache.has?("a")
    Cache.set("a", 2)
    assert Cache.get("a") == :miss
    Cache.set("a", 3, ttl: 0)
    assert Cache.get("a") == {:ok, 3}
    assert Memory.get(server, "a") == {:ok, 1}
  end
end
