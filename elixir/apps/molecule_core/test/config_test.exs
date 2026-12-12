defmodule Molecule.ConfigTest do
  use ExUnit.Case
  alias Molecule.{Bond, Config}
  alias Molecule.Config.Env

  setup do
    original = Bond.get("config")
    Bond.unbond("config")
    on_exit(fn -> if original, do: Config.set_provider(original), else: Bond.unbond("config") end)
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/config.mjs", __DIR__)])
    %{ref: Jason.decode!(raw), env: start_supervised!({Env, []})}
  end

  defp json(data), do: Jason.decode!(Jason.encode!(data))

  test "published configuration accessors, typed reads and unsupported validation", %{
    ref: r,
    env: pid
  } do
    refute Config.has_provider?()
    assert_raise ArgumentError, r["missing"], fn -> Config.get("no") end
    Config.set_provider({__MODULE__, nil})
    assert_raise ArgumentError, r["unsupported"], fn -> Config.validate([]) end
    Config.set_provider({Env, pid})
    assert Config.has_provider?()
    assert Config.get_provider() == {Env, pid}
    assert_raise ArgumentError, r["required"], fn -> Config.get_required("MISSING") end

    for row <- r["rows"] do
      Env.set(pid, "N", row["value"])
      assert Config.get("N", "default") == row["get"]
      assert Config.has?("N") == row["has"]
      assert Config.get_required("N") == row["required"]
      assert Config.get_boolean("N", true) == row["bool"]
      assert Config.get_string("N") == row["string"]
      assert Config.get_json("N", "invalid") == row["json"]
      assert Config.get_number("N", -123) == row["number"]
    end

    assert json([
             Config.get("X", "abc"),
             Config.get_string("X", "str"),
             Config.get_boolean("X", false),
             Config.get_number("X", 7),
             Config.get_json("X", []),
             Config.has?("X"),
             Config.validate([%{"key" => "N", "type" => "string"}])
           ]) == r["fallback"]
  end

  test "published environment mutation and ordered schema diagnostics", %{ref: r, env: pid} do
    for row <- r["rows"] do
      Env.set(pid, "N", row["value"])
      assert Env.get_all(pid) == row["all"]
      assert json(Env.validate(pid, r["schema"])) == row["validation"]
    end

    assert Env.has?(:system, "PATH")
    assert is_binary(Env.get(:system, "PATH", nil))
  end
end
