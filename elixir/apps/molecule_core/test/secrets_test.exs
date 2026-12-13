defmodule Molecule.SecretsTest do
  use ExUnit.Case
  alias Molecule.{Secrets, Bond}

  defmodule Fixture do
    @behaviour Molecule.Secrets
    @impl true
    def get(_, "MOLECULE_TEST_A"), do: "mock-value"
    def get(_, "MOLECULE_TEST_B"), do: "mismatch"
    def get(_, _), do: nil
  end

  test "ordered definitions, provisioners, masked validation, resolution and reports match npm" do
    {json, 0} =
      System.cmd("node", [Path.expand("../../../reference/config-reference.mjs", __DIR__)])

    ref = Jason.decode!(json)
    defs = ref["defs"]
    keys = Enum.map(defs, & &1["key"])
    original = Map.new(keys, &{&1, System.get_env(&1)})
    state = Agent.get(Secrets, & &1)

    on_exit(fn ->
      Agent.update(Secrets, fn _ -> state end)

      for {key, v} <- original,
          do: if(v, do: System.put_env(key, v), else: System.delete_env(key))

      Bond.unbond("logger")
      Bond.unbond("secrets")
    end)

    Enum.each(keys, &System.delete_env/1)
    assert Secrets.definitions() == ref["common"]
    Secrets.register_many(defs)
    Secrets.register(hd(defs))
    assert Secrets.definitions() == ref["common"] ++ defs
    Secrets.register_provisioner(%{"service" => "test", "secrets" => defs})
    assert Secrets.provisioner_for(hd(keys)) == Secrets.provisioner(ref["service"])
    assert Secrets.provisioner_for(hd(keys))["service"] == "test"
    Secrets.set_provider(Fixture)
    assert Secrets.has_provider?()
    assert Secrets.validate(defs) == ref["validation"]
    assert Secrets.configured?(defs) == ref["configured"]
    report = Secrets.report(keys ++ ["UNKNOWN"])
    assert report == ref["report"]
    Bond.bond("logger", %{info: &send(self(), {:log, &1}), warn: &send(self(), {:log, &1})})
    assert Secrets.log_report(report) == report
    for line <- ref["logs"], do: assert_receive({:log, ^line})
    refute_received {:log, _}
    assert_raise ArgumentError, ref["missing"], fn -> Secrets.required!(Enum.at(keys, 3)) end
    assert Secrets.not_configured(Enum.at(keys, 3), "analytics") == ref["error"]
    assert Secrets.resolve_all(keys) == :ok
    assert System.get_env(hd(keys)) == ref["synced"]
    assert Secrets.required!(hd(keys)) == ref["synced"]
    Secrets.register_package("@molecule/api-cache-redis")
    assert Secrets.definition("REDIS_URL")["default"] == "redis://localhost:6379"
  end
end
