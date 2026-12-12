defmodule Molecule.InstanceLeadership.PostgreSQL.Session do
  @moduledoc false
  @behaviour Postgrex.SimpleConnection
  @impl true
  def init(_), do: {:ok, nil}
  @impl true
  def notify(_, _, _), do: :ok
  @impl true
  def handle_call(sql, from, _), do: {:query, sql, from}
  @impl true
  def handle_result(results, from) do
    Postgrex.SimpleConnection.reply(from, results)
    {:noreply, nil}
  end
end

defmodule Molecule.InstanceLeadership.PostgreSQL do
  @moduledoc "Session advisory lock with a dedicated non-reconnecting PostgreSQL connection."
  use GenServer
  @behaviour Molecule.InstanceLeadership
  alias Postgrex.SimpleConnection
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  @impl true
  def state(pid), do: GenServer.call(pid, :state)
  @impl true
  def is_leader(pid), do: state(pid) == "leader"
  @impl true
  def acquire(pid, callbacks), do: GenServer.cast(pid, {:acquire, callbacks})
  @impl true
  def release(pid), do: GenServer.call(pid, :release, 20000)
  @impl true
  def init(opts) do
    Process.flag(:trap_exit, true)
    id = Keyword.get(opts, :lock_id, 8_675_310)

    unless is_integer(id) and id in -9_223_372_036_854_775_808..9_223_372_036_854_775_807,
      do: raise(ArgumentError, "Expected a signed 64-bit lock id")

    {:ok, %{opts: opts, id: id, status: "follower", conn: nil, callbacks: nil, timer: nil}}
  end

  @impl true
  def handle_call(:state, _, s), do: {:reply, s.status, s}

  def handle_call(:release, _, s) do
    if s.timer, do: Process.cancel_timer(s.timer)
    close(s)
    {:reply, :ok, %{s | status: "stopped", timer: nil, conn: nil}}
  end

  @impl true
  def handle_cast({:acquire, c}, %{status: "follower", callbacks: nil} = s) do
    send(self(), :attempt)
    {:noreply, %{s | callbacks: c}}
  end

  def handle_cast({:acquire, _}, s), do: {:noreply, s}

  defp connect(s) do
    url = s.opts[:connection_string] || System.get_env("DATABASE_URL")

    if url in [nil, ""] do
      {:error, :missing_url}
    else
      args =
        Ecto.Repo.Supervisor.parse_url(url)
        |> Keyword.merge(Keyword.take(s.opts, [:ssl]))
        |> Keyword.merge(connect_timeout: 10000, timeout: 5000, auto_reconnect: false)

      SimpleConnection.start_link(__MODULE__.Session, [], args)
    end
  rescue
    _ -> {:error, :connection}
  end

  defp query(pid, sql) do
    SimpleConnection.call(pid, sql, 5000)
  catch
    :exit, _ -> :lost
  end

  defp close(%{conn: nil}), do: :ok

  defp close(s) do
    if s.status == "leader", do: query(s.conn, "SELECT pg_advisory_unlock(#{s.id}::bigint)")
    GenServer.stop(s.conn, :normal, 5000)
  catch
    :exit, _ -> Process.exit(s.conn, :kill)
  end

  defp callback(s, k) do
    if f = s.callbacks[k] do
      Task.Supervisor.start_child(Molecule.InstanceLeadership.Tasks, fn ->
        try do
          f.()
        rescue
          _ -> Molecule.Logger.error(["Leadership callback failed", k])
        end
      end)
    end
  end

  defp schedule(s) do
    value = s.opts[:retry_ms]
    delay = if is_function(value, 0), do: value.(), else: value
    delay = if is_number(delay), do: max(50, trunc(delay)), else: 2000
    %{s | timer: Process.send_after(self(), :attempt, delay)}
  end

  defp lost(s) do
    if s.timer, do: Process.cancel_timer(s.timer)
    if s.status == "leader", do: callback(s, :on_lost)
    if s.conn && Process.alive?(s.conn), do: Process.exit(s.conn, :kill)
    schedule(%{s | conn: nil, status: "follower"})
  end

  defp beat(s), do: %{s | timer: Process.send_after(self(), {:beat, s.conn}, 5000)}
  @impl true
  def handle_info(:attempt, %{status: "follower"} = s) do
    case if(s.conn, do: {:ok, s.conn}, else: connect(s)) do
      {:ok, pid} ->
        setup = if s.conn, do: "", else: "SET idle_session_timeout = '15s'; "
        result = query(pid, setup <> "SELECT pg_try_advisory_lock(#{s.id}::bigint)")
        s = %{s | conn: pid, timer: nil}

        case is_list(result) && List.last(result) do
          %{rows: [["t"]]} ->
            callback(s, :on_acquired)
            {:noreply, beat(%{s | status: "leader"})}

          %{rows: [["f"]]} ->
            {:noreply, schedule(s)}

          _ ->
            {:noreply, lost(s)}
        end

      _ ->
        {:noreply, schedule(s)}
    end
  end

  def handle_info({:beat, pid}, %{conn: pid, status: "leader"} = s) do
    case query(pid, "SELECT 1") do
      [%{rows: [["1"]]}] -> {:noreply, beat(s)}
      _ -> {:noreply, lost(s)}
    end
  end

  def handle_info({:EXIT, pid, _}, %{conn: pid} = s), do: {:noreply, lost(s)}
  def handle_info(_, s), do: {:noreply, s}
  @impl true
  def terminate(_, s), do: close(s)
end
