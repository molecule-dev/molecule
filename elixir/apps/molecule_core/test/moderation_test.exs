defmodule Molecule.AI.ModerationTest do
  use ExUnit.Case
  alias Molecule.{AI, Database, Bond}
  alias Molecule.AI.Moderation

  def chat(_, p) do
    send(self(), {:prompt, p})

    case Process.get(:reply) do
      "failed" -> [%{type: "error", message: "private detail"}]
      "exception" -> raise "private detail"
      raw -> [%{type: "text", content: raw}]
    end
  end

  defp json(v), do: Jason.decode!(Jason.encode!(v))

  test "published moderation scoring, threshold ties, degraded policy and audit persistence" do
    old = Bond.get("ai")
    AI.set_provider({__MODULE__, []})
    id = Ecto.UUID.generate()
    where = [%{"field" => "resource_id", "operator" => "=", "value" => id}]

    on_exit(fn ->
      if old, do: Bond.bond("ai", old), else: Bond.unbond("ai")
      Database.delete_many("moderation_audit_log", where)
    end)

    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/moderation.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert length(ref["cases"]) == 20
    assert Moderation.default_policy() == ref["policy"]

    for row <- ref["cases"] do
      Process.put(:reply, row["reply"])
      expected = row["audit"]

      decision =
        Moderation.moderate(%{
          content: row["content"],
          ownerId: "owner",
          resource: %{type: "note", id: id},
          policy: row["policy"],
          audit: row["enabled"]
        })

      assert json(decision) == row["result"]
      assert_received {:prompt, p}
      assert json(p) == row["prompt"]

      if row["enabled"] do
        assert expected["table"] == "moderation_audit_log"
        [saved] = Database.find_many("moderation_audit_log", %{"where" => where})
        data = saved |> Map.drop(~w(id created_at)) |> Map.update!("scores", &Jason.decode!/1)
        assert data == Map.put(expected["data"], "resource_id", id)
        Database.delete_many("moderation_audit_log", where)
      else
        assert Database.count("moderation_audit_log", where) == 0
      end
    end
  end
end
