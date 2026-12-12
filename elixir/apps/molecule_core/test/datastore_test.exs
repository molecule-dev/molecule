defmodule Molecule.DatabaseContractTest do
  use ExUnit.Case
  alias Molecule.{Bond, Database}
  alias Molecule.Database.EctoPool

  defmodule Pool do
    @behaviour Molecule.Database.Pool
    @impl true
    def query(owner, sql, args), do: send(owner, {sql, args})
    @impl true
    def connect(owner), do: owner
    @impl true
    def close(owner), do: send(owner, :closed)
    @impl true
    def with_transaction(owner, fun) do
      send(owner, "begin")

      try do
        result = fun.(:transaction)
        send(owner, "commit")
        result
      rescue
        e ->
          send(owner, "rollback")
          reraise e, __STACKTRACE__
      end
    end
  end

  setup_all do
    db = System.get_env("MOLECULE_DATABASE", "sqlite")
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/datastore.mjs", __DIR__), db])
    %{reference: Jason.decode!(raw)}
  end

  setup do
    saved = for key <- ~w(database database-migrator datastore), do: {key, Bond.get(key)}

    on_exit(fn ->
      for {key, value} <- saved, do: if(value, do: Bond.bond(key, value), else: Bond.unbond(key))
    end)

    :ok
  end

  defp op(name), do: name |> Macro.underscore() |> String.to_existing_atom()

  test "published database registry, transaction scope and query guards", %{reference: ref} do
    for key <- ~w(database database-migrator datastore), do: Bond.unbond(key)
    refute Database.has_pool?()
    refute Database.has_store?()
    refute Database.has_migrator?()
    assert map_size(ref["missing"]) == 3

    for {k, msg} <- ref["missing"],
        do: assert_raise(ArgumentError, msg, fn -> apply(Database, op(k), []) end)

    assert length(ref["guards"]) == 44

    for row <- ref["guards"] do
      args = if row["method"] == "updateMany", do: [%{}], else: []

      assert_raise ArgumentError, row["message"], fn ->
        apply(Database, op(row["method"]), ["items", row["value"] | args])
      end
    end

    Database.set_migrator(fn path, opts -> fn -> send(self(), [path, opts]) end end)
    assert [Database.run_migrations("migrations", %{"namespace" => "demo"})] == ref["migration"]
    assert_received ["migrations", %{"namespace" => "demo"}]
    Database.set_pool({__MODULE__, nil})
    Database.set_store({Database.SQLStore, Database.SQLite})
    assert [Database.has_pool?(), Database.has_store?(), Database.has_migrator?()] == ref["flags"]

    assert_raise ArgumentError, ref["unsupported"], fn ->
      Database.with_transaction(fn -> flunk() end)
    end

    Database.set_pool({Pool, self()})
    assert Database.connect() == self()
    assert Database.query("select 1") == {"select 1", []}
    assert_received {"select 1", []}

    Database.with_transaction(fn ->
      assert Database.active_transaction() == :transaction
      assert Task.await(Task.async(fn -> Database.active_transaction() end)) == nil
      Database.with_transaction(fn -> send(self(), "nested") end)
    end)

    assert_raise RuntimeError, "abort", fn ->
      Database.with_transaction(fn -> raise "abort" end)
    end

    refute Database.active_transaction()

    events =
      for _ <- 1..5 do
        assert_received event
        event
      end

    assert events ++ ["abort"] == ref["tx"]
    assert Database.close() == :closed
    assert_received :closed
  end

  test "published SQL store CRUD, filters, limits and transaction rollback", %{reference: ref} do
    exercise(ref)
  end

  for {db, repo, key, url} <- [
        {"mysql", Database.MySQL, "MYSQL_URL",
         "mysql://root:mysql@127.0.0.1:3306/elixir_contracts"},
        {"postgresql", Database.PostgreSQL, "DATABASE_URL",
         "postgres://postgres:postgres@127.0.0.1:5432/postgres"}
      ] do
    @db db
    @repo repo
    @key key
    @url url
    @tag :live
    test "live #{@db} store compares all CRUD calls against the published bond" do
      unless Process.whereis(@repo),
        do: start_supervised!({@repo, [url: @url, log: false, pool_size: 2]})

      Database.set_pool({@repo, @repo})
      Database.set_store({Database.SQLStore, @repo})

      {raw, 0} =
        System.cmd("node", [Path.expand("../../../reference/datastore.mjs", __DIR__), @db],
          env: [{@key, @url}]
        )

      exercise(Jason.decode!(raw))
    end
  end

  defp exercise(ref) do
    table = "contract_" <> String.replace(Ecto.UUID.generate(), "-", "")

    Database.query(
      "CREATE TABLE #{table} (id VARCHAR(64) PRIMARY KEY, title VARCHAR(120), score INTEGER, note VARCHAR(32))"
    )

    try do
      assert length(ref["calls"]) == 33

      for row <- ref["calls"] do
        run = fn -> apply(Database, op(row["method"]), [table | row["args"]]) end

        if msg = row["error"] do
          assert_raise ArgumentError, msg, run
        else
          assert run.() |> Jason.encode!() |> Jason.decode!() == row["result"]
        end
      end

      assert Database.count(table) == 0

      assert_raise RuntimeError, "cancel", fn ->
        Database.with_transaction(fn ->
          Database.with_transaction(fn ->
            assert %{data: %{"id" => id}, affected: 1} =
                     Database.create(table, %{"title" => "discard"})

            assert {:ok, ^id} = Ecto.UUID.cast(id)
            assert Database.count(table) == 1
          end)

          raise "cancel"
        end)
      end

      assert Database.count(table) == 0
      Database.with_transaction(fn -> Database.create(table, %{"title" => "commit"}) end)
      conn = Database.connect()

      try do
        assert %{rows: [%{"title" => "commit"}]} =
                 EctoPool.connection_query(conn, "SELECT title FROM #{table}")
      after
        EctoPool.release(conn)
      end
    after
      Database.query("DROP TABLE IF EXISTS #{table}")
    end
  end
end
