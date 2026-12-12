defmodule Molecule.DatabaseTest do
  use ExUnit.Case
  alias Molecule.Database.{PostgreSQL, MySQL}
  alias Molecule.Vector.Pgvector
  @moduletag :live

  test "pgvector upserts and cosine ordering respect namespaces" do
    start_supervised!(
      {PostgreSQL,
       hostname: "127.0.0.1",
       username: "postgres",
       password: "postgres",
       database: "postgres",
       log: false,
       pool_size: 2}
    )

    PostgreSQL.query!("CREATE EXTENSION IF NOT EXISTS vector")
    Pgvector.init(PostgreSQL)
    namespace = Ecto.UUID.generate()

    try do
      Pgvector.upsert(PostgreSQL, namespace, "a", [1, 0])
      Pgvector.upsert(PostgreSQL, namespace, "b", [0, 1])
      assert [{"b", +0.0}, {"a", 1.0}] = Pgvector.nearest(PostgreSQL, namespace, [0, 1], 2)
      Pgvector.upsert(PostgreSQL, namespace, "b", [0, -1])
      assert [{"a", 1.0}, {"b", 2.0}] = Pgvector.nearest(PostgreSQL, namespace, [0, 1], 2)
      assert [] = Pgvector.nearest(PostgreSQL, Ecto.UUID.generate(), [0, 1], 2)
    after
      Pgvector.delete(PostgreSQL, namespace)
    end
  end

  test "MySQL binds parameters and rolls back transactional writes" do
    start_supervised!(
      {MySQL,
       hostname: "127.0.0.1",
       username: "root",
       password: "mysql",
       database: "elixir_contracts",
       log: false,
       pool_size: 1}
    )

    MySQL.query!("CREATE TEMPORARY TABLE sample (id INT PRIMARY KEY, label VARCHAR(100))")

    assert {:error, :revert} =
             MySQL.transaction(fn ->
               MySQL.query!("INSERT INTO sample (id,label) VALUES (?,?)", [42, "café"])
               assert [["café"]] = MySQL.query!("SELECT label FROM sample WHERE id=?", [42]).rows
               MySQL.rollback(:revert)
             end)

    assert [[0]] = MySQL.query!("SELECT count(*) FROM sample").rows
  end
end
