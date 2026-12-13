defmodule Molecule.PermissionsTest do
  use ExUnit.Case
  alias Molecule.Permissions
  alias Molecule.Permissions.Custom

  test "scoped grants, conditions, wildcards, revocation and cleanup match npm" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/permissions.mjs", __DIR__)])
    on_exit(fn -> Molecule.Bond.unbond("permissions") end)
    assert [_, _] = cases = Jason.decode!(json)

    for %{"wildcards" => wildcards, "calls" => calls} <- cases do
      pid = start_supervised!({Custom, wildcards: wildcards}, id: {Custom, wildcards})
      Permissions.set_provider(Custom, pid)
      assert length(calls) >= 25

      for c <- calls do
        result = apply(Permissions, Molecule.Provider.function(c["operation"]), c["args"])
        assert if(result == :ok, do: "ok", else: result) == c["result"], inspect(c)
      end

      Permissions.add_permission("new", %{"action" => "read", "resource" => "note"})
      assert [%{"id" => id}] = Permissions.get_permissions("new")
      assert id =~ ~r/^perm-\d+-[a-z0-9]{6}$/

      1..16
      |> Task.async_stream(fn _ -> Permissions.assign("alice", "new") end)
      |> Enum.each(&assert({:ok, :ok} == &1))

      assert [%{"name" => "new"}] = Permissions.get_roles("alice")
      assert Permissions.can("alice", "read", "note")
    end
  end
end
