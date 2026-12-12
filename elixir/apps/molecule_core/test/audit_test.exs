defmodule Molecule.AuditTest do
  use ExUnit.Case
  alias Molecule.{Audit, Bond, Database}
  import Ecto.Query
  @moduletag :tmp_dir
  setup do
    actor = Ecto.UUID.generate()
    original = Bond.get("audit")

    on_exit(fn ->
      if original, do: Bond.bond("audit", original), else: Bond.unbond("audit")
      Database.repo().delete_all(from(a in "audit_log", where: a.actor == ^actor))
    end)

    %{actor: actor}
  end

  defp reference(kind, path, actor, mode, rows) do
    {raw, 0} =
      System.cmd("node", [
        Path.expand("../../../reference/audit.mjs", __DIR__),
        kind,
        path,
        actor,
        mode,
        Jason.encode!(rows)
      ])

    Jason.decode!(raw)
  end

  for {kind, provider} <- [{"database", Audit.Database}, {"file", Audit.File}] do
    @kind kind
    @provider provider
    test "published #{@kind} audit log, filters, pagination and export bytes", %{
      tmp_dir: dir,
      actor: actor
    } do
      Audit.set_provider(@provider, directory: dir, max_file_size: 100)
      seed = reference(@kind, dir, actor, "seed", [])

      if @kind == "database" do
        [row] = seed

        Database.repo().insert_all("audit_log", [
          Map.new(row, fn {k, v} -> {String.to_existing_atom(k), v} end)
        ])
      end

      for i <- 1..3 do
        assert :ok =
                 Audit.log(%{
                   "actor" => actor,
                   "action" => "delete",
                   "resource" => "post",
                   "resourceId" => to_string(i),
                   "details" => %{"value" => "comma, quote\""},
                   "userAgent" => "a\nb"
                 })
      end

      rows =
        if @kind == "database" do
          Database.repo().all(
            from(a in "audit_log",
              where: a.actor == ^actor,
              select:
                map(a, [
                  :id,
                  :actor,
                  :action,
                  :resource,
                  :resource_id,
                  :details,
                  :user_agent,
                  :ip,
                  :timestamp
                ])
            )
          )
        else
          assert length(File.ls!(dir)) == 4
          File.write!(Path.join(dir, "audit-extra.ndjson"), "broken\n{}\n")
          []
        end

      assert Audit.query(%{"actor" => actor})["total"] == 4
      refs = reference(@kind, dir, actor, "compare", rows)
      assert length(refs) == 7

      for ref <- refs do
        assert Audit.query(ref["query"]) == ref["result"]
        assert Audit.audit_export(ref["query"], "json") == ref["json"]
        assert Audit.audit_export(ref["query"], "csv") == ref["csv"]
      end
    end
  end

  test "audit rotation serializes writers and refuses symbolic links", %{tmp_dir: dir} do
    opts = [directory: dir, max_file_size: 1]
    entry = %{"actor" => "a", "action" => "read", "resource" => "r"}
    target = Path.join(dir, "outside")
    File.write!(target, "private")
    link = Path.join(dir, "audit-#{Date.utc_today()}.ndjson")
    File.ln_s!(target, link)
    assert_raise File.Error, fn -> Audit.File.log(opts, entry) end
    assert Audit.File.query(opts, %{})["total"] == 0
    assert File.read!(target) == "private"
    File.rm!(link)

    for bad <- [[file_prefix: "../bad"], [max_file_size: 0]],
        do: assert_raise(ArgumentError, fn -> Audit.File.log(bad, entry) end)

    tasks = for _ <- 1..10, do: Task.async(fn -> Audit.File.log(opts, entry) end)
    assert Task.await_many(tasks) == List.duplicate(:ok, 10)
    assert Audit.File.query(opts, %{})["total"] == 10
    assert length(File.ls!(dir)) == 11

    for path <- Path.wildcard(Path.join(dir, "*.ndjson")),
        do: assert(Bitwise.band(File.stat!(path).mode, 0o777) == 0o600)
  end
end
