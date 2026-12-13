defmodule Molecule.Database.Pool do
  @callback query(term(), String.t(), list()) :: map()
  @callback connect(term()) :: term()
  @callback close(term()) :: term()
  @callback with_transaction(term(), (term() -> term())) :: term()
  @optional_callbacks with_transaction: 2
end

defmodule Molecule.Database.Store do
  @callback find_by_id(term(), String.t(), term()) :: map() | nil
  @callback find_one(term(), String.t(), list()) :: map() | nil
  @callback find_many(term(), String.t(), map()) :: list()
  @callback count(term(), String.t(), list()) :: integer()
  @callback create(term(), String.t(), map()) :: map()
  @callback update_by_id(term(), String.t(), term(), map()) :: map()
  @callback update_many(term(), String.t(), list(), map()) :: map()
  @callback delete_by_id(term(), String.t(), term()) :: map()
  @callback delete_many(term(), String.t(), list()) :: map()
end

defmodule Molecule.Database.EctoPool do
  @behaviour Molecule.Database.Pool
  alias Molecule.Database.{Dialects, MySQL, PostgreSQL, SQLite}

  def bond_name(PostgreSQL), do: "database-postgresql"
  def bond_name(MySQL), do: "database-mysql"
  def bond_name(SQLite), do: "database-sqlite"
  def bond_name(_), do: "database"

  def sql_capabilities(repo), do: Dialects.sql_capabilities(repo)

  def stats(repo) do
    pool_size =
      try do
        repo.config()[:pool_size] || 10
      rescue
        _ -> 10
      end

    %{total: pool_size, idle: pool_size, waiting: 0}
  end

  def register_lifecycle(repo) do
    ready =
      Molecule.Lifecycle.register(:readiness, %{
        name: "database",
        critical: true,
        timeout_ms: 2000,
        description: "Database answers SELECT 1",
        check: fn ->
          try do
            query(repo, "SELECT 1", [])
            %{ok: true}
          rescue
            e -> %{ok: false, detail: Exception.message(e)}
          end
        end
      })

    stop =
      Molecule.Lifecycle.register(:shutdown, %{
        name: "database-pool",
        order: 40,
        timeout_ms: 10_000,
        run: fn ->
          if Process.whereis(repo) != nil, do: close(repo), else: :ok
        end
      })

    fn ->
      ready.()
      stop.()
    end
  end

  @impl true
  def query(repo, text, values) do
    if Molecule.Database.active_transaction() == nil and
         Regex.match?(~r/\A\s*(?:BEGIN|START\s+TRANSACTION)\b/i, text) do
      raise ArgumentError,
            "Cannot open a transaction via pooled query(); use Database.with_transaction/1 instead."
    end

    result = repo.query!(text, values)
    rows = for row <- result.rows || [], do: Map.new(Enum.zip(result.columns, row))
    %{rows: rows, rowCount: result.num_rows}
  rescue
    e in ArgumentError ->
      reraise e, __STACKTRACE__

    e ->
      Molecule.Analytics.track_bond_failure(%{
        bond: bond_name(repo),
        operation: "query",
        error: %{name: inspect(e.__struct__), message: Exception.message(e)}
      })

      reraise e, __STACKTRACE__
  end

  @impl true
  def with_transaction(repo, fun) do
    case repo.transaction(fn -> fun.({__MODULE__, repo}) end) do
      {:ok, result} ->
        result

      {:error, reason} ->
        Molecule.Analytics.track_bond_failure(%{
          bond: bond_name(repo),
          operation: "rollback",
          error: %{name: "TransactionError", message: inspect(reason)}
        })

        raise "Database rollback: #{inspect(reason)}"
    end
  end

  @impl true
  def close(repo) do
    repo.stop()
  rescue
    e ->
      Molecule.Analytics.track_bond_failure(%{
        bond: bond_name(repo),
        operation: "end",
        error: %{name: inspect(e.__struct__), message: Exception.message(e)}
      })

      reraise e, __STACKTRACE__
  end

  @impl true
  def connect(repo), do: connect(repo, [])

  def connect(repo, opts) do
    if Molecule.Database.active_transaction() != nil do
      raise ArgumentError,
            "Cannot check out an independent connection inside an active transaction."
    end

    owner = self()
    ref = make_ref()
    on_loss = Keyword.get(opts, :on_connection_loss)

    task =
      Task.Supervisor.async_nolink(Molecule.Database.Connections, fn ->
        mon = Process.monitor(owner)

        repo.checkout(
          fn ->
            send(owner, {ref, :connected})
            serve(repo, owner, mon)
          end,
          timeout: :infinity
        )
      end)

    if is_function(on_loss, 1) do
      Task.start(fn ->
        m = Process.monitor(task.pid)

        receive do
          {:DOWN, ^m, :process, _, :normal} -> :ok
          {:DOWN, ^m, :process, _, reason} -> on_loss.(reason)
        end
      end)
    end

    receive do
      {^ref, :connected} ->
        task

      {:DOWN, monitor, :process, _, reason} when monitor == task.ref ->
        Molecule.Analytics.track_bond_failure(%{
          bond: bond_name(repo),
          operation: "connect",
          error: %{name: "ConnectionError", message: inspect(reason)}
        })

        exit(reason)
    after
      15_000 ->
        Task.shutdown(task, :brutal_kill)

        Molecule.Analytics.track_bond_failure(%{
          bond: bond_name(repo),
          operation: "connect",
          error: %{name: "TimeoutError", message: "Database connection timeout"}
        })

        raise "Database connection timeout"
    end
  end

  defp serve(repo, owner, mon) do
    receive do
      {:DOWN, ^mon, :process, _, _} ->
        :ok

      {^owner, :release} ->
        :ok

      {^owner, id, sql, params} ->
        result =
          try do
            {:ok, query(repo, sql, params)}
          rescue
            e -> {:error, e}
          end

        send(owner, {id, result})
        serve(repo, owner, mon)
    end
  end

  def connection_query(%Task{owner: owner} = task, sql, params \\ []) when owner == self() do
    id = make_ref()
    send(task.pid, {self(), id, sql, params})

    receive do
      {^id, {:ok, result}} -> result
      {^id, {:error, e}} -> raise e
      {:DOWN, mon, :process, _, reason} when mon == task.ref -> exit(reason)
    after
      30_000 ->
        Task.shutdown(task, :brutal_kill)
        raise "Database query timeout"
    end
  end

  def release(%Task{owner: owner} = task) when owner == self() do
    send(task.pid, {owner, :release})
    Task.await(task)
  end
end
