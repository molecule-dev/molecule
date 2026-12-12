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
  @impl true
  def query(repo, text, values) do
    result = repo.query!(text, values)
    rows = for row <- result.rows || [], do: Map.new(Enum.zip(result.columns, row))
    %{rows: rows, rowCount: result.num_rows}
  end

  @impl true
  def with_transaction(repo, fun) do
    case repo.transaction(fn -> fun.({__MODULE__, repo}) end) do
      {:ok, result} -> result
      {:error, reason} -> raise "Database rollback: #{inspect(reason)}"
    end
  end

  @impl true
  def close(repo), do: repo.stop()
  @impl true
  def connect(repo) do
    owner = self()
    ref = make_ref()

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

    receive do
      {^ref, :connected} -> task
      {:DOWN, monitor, :process, _, reason} when monitor == task.ref -> exit(reason)
    after
      15_000 ->
        Task.shutdown(task, :brutal_kill)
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
