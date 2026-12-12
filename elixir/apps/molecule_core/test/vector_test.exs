defmodule Molecule.VectorTest do
  use ExUnit.Case
  alias Molecule.Vector.{Memory, Chroma}

  defp ref(kind, prefix, phase) do
    {raw, 0} =
      System.cmd("node", [
        Path.expand("../../../reference/vector.mjs", __DIR__),
        kind,
        prefix,
        phase
      ])

    Jason.decode!(raw)
  end

  defp json(v), do: Jason.decode!(Jason.encode!(v))

  defp verify(mod, opts, n) do
    assert mod.name() == n["name"]
    assert mod.list_collections(opts) == n["names"]

    for row <- n["rows"] do
      assert length(row["queries"]) == length(row["answers"])

      for {q, answer} <- Enum.zip(row["queries"], row["answers"]) do
        assert json(mod.query(opts, q)) == answer
      end

      name = row["params"]["name"]
      assert json(mod.fetch(opts, %{collection: name, ids: row["ids"]})) == row["fetched"]
    end
  end

  test "published memory vector metrics, filters, ordering and atomic writes" do
    pid = start_supervised!(Memory)
    n = ref("memory", "test", "create")

    for row <- n["rows"] do
      params = row["params"]
      name = params["name"]
      assert :ok = Memory.create_collection(pid, params)
      assert :ok = Memory.create_collection(pid, params)
      assert :ok = Memory.upsert(pid, %{collection: name, records: n["records"]})
      [dimension, invalid, filter] = row["errors"]

      assert_raise ArgumentError, dimension, fn ->
        Memory.create_collection(pid, %{params | "dimension" => 3})
      end

      assert_raise ArgumentError, invalid, fn ->
        Memory.upsert(pid, %{
          collection: name,
          records: [%{id: "aborted", embedding: [1, 0]}, %{id: "invalid", embedding: []}]
        })
      end

      assert Memory.fetch(pid, %{collection: name, ids: ["aborted"]}) == []

      assert_raise ArgumentError, filter, fn ->
        Memory.query(pid, %{
          collection: name,
          embedding: [1, 0],
          filter: [%{field: "n", operator: "bad", value: 0}]
        })
      end
    end

    verify(Memory, pid, n)

    for row <- n["rows"] do
      name = row["params"]["name"]
      assert :ok = Memory.delete(pid, %{collection: name, ids: ["b"]})
      assert Memory.fetch(pid, %{collection: name, ids: ["a", "b"]}) == row["remaining"]
      assert :ok = Memory.delete_collection(pid, name)
    end

    assert Memory.list_collections(pid) == []

    assert_raise ArgumentError, n["missing"], fn ->
      Memory.query(pid, %{collection: "absent", embedding: []})
    end
  end

  @tag :live
  test "published Chroma exchanges collections, metadata, distances and filters in both directions" do
    prefix = "ex-" <> Ecto.UUID.generate() <> "-"
    opts = [collection_prefix: prefix, host: "127.0.0.1", port: 8100, api_key: ""]

    on_exit(fn ->
      for name <- Chroma.list_collections(opts), do: Chroma.delete_collection(opts, name)
    end)

    exchange(Chroma, opts, prefix)
  end

  @tag :live
  test "published pgvector exchanges collections, metadata, distances and filters in both directions" do
    alias Molecule.Database.PostgreSQL
    alias Molecule.Vector.Pgvector.Collections

    start_supervised!(
      {PostgreSQL,
       hostname: "127.0.0.1",
       username: "postgres",
       password: "postgres",
       database: "postgres",
       log: false,
       pool_size: 2}
    )

    prefix = "ex_" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower) <> "_"
    opts = Collections.new(PostgreSQL, table_prefix: prefix)

    try do
      exchange(Collections, opts, prefix)
    after
      for name <- Collections.list_collections(opts),
          do: Collections.delete_collection(opts, name)

      PostgreSQL.query!("DROP TABLE #{opts.registry}")
    end
  end

  @tag :live
  test "supervised pgvector pool runs independently from the account database" do
    alias Molecule.Vector.Pgvector.Pool
    name = "test_" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)
    pid = start_supervised!({Pool, url: "postgres://postgres:postgres@127.0.0.1:5432/postgres"})
    assert :ok = Pool.create_collection(pid, %{name: name, dimension: 2})

    try do
      assert name in Pool.list_collections(pid)

      assert :ok =
               Pool.upsert(pid, %{collection: name, records: [%{id: "test", embedding: [1, 0]}]})

      assert [%{record: %{id: "test"}}] = Pool.query(pid, %{collection: name, embedding: [1, 0]})
    after
      Pool.delete_collection(pid, name)
    end
  end

  defp exchange(mod, opts, prefix) do
    n = ref(mod.name(), prefix, "create")
    for [value, limit] <- n["limits"] || [], do: assert(mod.clamp_top_k(value) == limit)
    verify(mod, opts, n)

    for row <- n["rows"] do
      name = row["params"]["name"]
      assert :ok = mod.delete(opts, %{collection: name, ids: ["a", "b", "c"]})
      assert [] == mod.fetch(opts, %{collection: name, ids: ["a", "b", "c"]})
      assert :ok = mod.delete_collection(opts, name)
      assert :ok = mod.create_collection(opts, row["params"])
      assert :ok = mod.upsert(opts, %{collection: name, records: n["records"]})
    end

    verify(mod, opts, n)
    read = ref(mod.name(), prefix, "verify")

    for {before_row, row} <- Enum.zip(n["rows"], read["rows"]) do
      assert row["answers"] == before_row["answers"]

      assert json(mod.fetch(opts, %{collection: row["params"]["name"], ids: ["a", "b"]})) ==
               row["remaining"]
    end
  end
end
