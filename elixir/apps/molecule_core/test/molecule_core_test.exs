defmodule Molecule.BondTest do
  use ExUnit.Case
  alias Molecule.Bond

  setup do
    on_exit(fn ->
      Bond.configure(strict: false)
      Bond.unbond_all("cache")
      Bond.unbond_all("queue")
    end)
  end

  test "singleton and named operations match published api-bond" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/bond.mjs", __DIR__)])
    Bond.bond("cache", "memory")
    Bond.bond("cache", "redis")
    Bond.bond("cache", "primary", "local")
    Bond.configure(strict: true)
    duplicate = assert_raise ArgumentError, fn -> Bond.bond("cache", "primary", "other") end

    actual = [
      Bond.fetch!("cache"),
      Bond.get_all("cache"),
      duplicate.message,
      Bond.unbond("cache"),
      Bond.unbond("cache"),
      Bond.bonded?("cache", "primary")
    ]

    missing = assert_raise ArgumentError, fn -> Bond.fetch!("cache") end
    Bond.unbond_all("cache")
    assert actual ++ [missing.message, Bond.bonded?("cache", "primary")] == :json.decode(json)
  end

  test "strict mode admits exactly one concurrent registration" do
    Bond.configure(strict: true)

    results =
      Task.async_stream(1..32, fn n ->
        try do
          Bond.bond("queue", n)
        rescue
          ArgumentError -> :duplicate
        end
      end)
      |> Enum.frequencies()

    assert results == %{{:ok, :ok} => 1, {:ok, :duplicate} => 31}
    assert Bond.fetch!("queue") in 1..32
  end
end
