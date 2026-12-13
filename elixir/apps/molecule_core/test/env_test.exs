defmodule Molecule.EnvTest do
  use ExUnit.Case
  alias Molecule.Secrets.Env
  @tag :tmp_dir
  test "layering, synchronization, escaped writes, deletion and invalid names match npm", %{
    tmp_dir: dir
  } do
    keys = ~w(MOLECULE_ENV_A MOLECULE_ENV_B)
    original = Map.new(keys, &{&1, System.get_env(&1)})

    on_exit(fn ->
      for {key, v} <- original,
          do: if(v, do: System.put_env(key, v), else: System.delete_env(key))
    end)

    [first, second, link, reference] =
      Enum.map(~w(base override link reference), &Path.join(dir, &1))

    File.write!(first, "MOLECULE_ENV_A=base\nMOLECULE_ENV_B='first'\n")
    File.write!(second, "MOLECULE_ENV_B=override\n")
    File.ln_s!(second, link)
    File.cp!(second, reference)

    {json, 0} =
      System.cmd("node", [Path.expand("../../../reference/env.mjs", __DIR__), first, reference])

    ref = Jason.decode!(json)
    opts = [layers: [first, link], override: true]
    assert Env.available?(opts) == ref["available"]
    assert Env.get_many(opts, keys) == ref["before"]
    Env.sync_to_env(opts, keys)
    assert Enum.map(keys, &System.get_env/1) == ref["synced"]
    Env.set(opts, hd(keys), ref["value"])
    assert Env.get_many(opts, keys) == ref["after"]
    Env.delete(opts, hd(keys))
    assert Env.get_many(opts, keys) == ref["removed"]
    assert File.lstat!(link).type == :symlink
    assert Bitwise.band(File.stat!(second).mode, 0o777) == ref["mode"]
    assert ref["mode"] == 0o600
    assert File.read!(second) == File.read!(reference)
    assert length(ref["errors"]) == 3

    for {{k, v}, error} <-
          Enum.zip([{"1invalid", "x"}, {"bad-key", "x"}, {"VALID", <<0>>}], ref["errors"]) do
      assert_raise ArgumentError, error, fn -> Env.set(opts, k, v) end
    end
  end
end
