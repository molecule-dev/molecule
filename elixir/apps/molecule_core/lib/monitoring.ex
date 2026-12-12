defmodule Molecule.Monitoring do
  @moduledoc "Health checks for registered dependencies, custom operations and HTTP services."
  alias Molecule.{Bond, Cache}
  @callback register(term(), map()) :: :ok
  @callback deregister(term(), String.t()) :: boolean()
  @callback run_all(term()) :: map()
  @callback get_latest(term()) :: map() | nil
  @callback get_registered_checks(term()) :: list()
  def expect, do: Bond.expect("monitoring")
  def set_provider(provider), do: Bond.bond("monitoring", provider)
  def has_provider?, do: Bond.bonded?("monitoring")
  def get_optional_provider, do: Bond.get("monitoring")

  def provider!,
    do:
      get_optional_provider() ||
        raise(ArgumentError, "Monitoring provider not configured. Call setProvider() first.")

  def run_all do
    {mod, pid} = provider!()
    mod.run_all(pid)
  end

  def get_latest do
    {mod, pid} = provider!()
    mod.get_latest(pid)
  end

  def create_custom_check(name, fun, category \\ "custom"),
    do: %{name: name, category: category, check: fun}

  def create_bond_check(type, name \\ nil, category \\ "bonds") do
    create_custom_check(
      name || "bond:#{type}",
      fn ->
        if Bond.bonded?(type),
          do: %{status: "operational"},
          else: down("Bond '#{type}' is not registered.")
      end,
      category
    )
  end

  def create_database_check(name \\ "database", category \\ "infrastructure") do
    create_custom_check(
      name,
      fn ->
        dependency("database", "Database pool unavailable.", fn {repo, _} ->
          Ecto.Adapters.SQL.query!(repo, "SELECT 1", [])
        end)
      end,
      category
    )
  end

  def create_cache_check(name \\ "cache", category \\ "infrastructure") do
    create_custom_check(
      name,
      fn ->
        dependency("cache", "Cache provider unavailable.", fn _ ->
          key = "__molecule_health_check__"
          :ok = Cache.set(key, 1, ttl: 5)
          Cache.get(key)
          Cache.delete(key)
        end)
      end,
      category
    )
  end

  defp dependency(type, missing, fun) do
    cond do
      !Bond.bonded?(type) ->
        down("#{String.capitalize(type)} bond not configured.")

      provider = Bond.get(type) ->
        timed(fn _ ->
          fun.(provider)
          %{status: "operational"}
        end)

      true ->
        down(missing)
    end
  end

  defp down(msg), do: %{status: "down", message: msg}

  defp timed(fun) do
    start = System.monotonic_time(:millisecond)
    elapsed = fn -> System.monotonic_time(:millisecond) - start end

    result =
      try do
        fun.(elapsed)
      rescue
        e -> down(Exception.message(e))
      catch
        :exit, reason -> down(Exception.format_exit(reason))
      end

    Map.put_new(result, :latencyMs, elapsed.())
  end

  def create_http_check(url, options \\ []) do
    uri = URI.new!(url)
    unless uri.host && uri.scheme in ["http", "https"], do: raise(ArgumentError, "Invalid URL")

    create_custom_check(
      options[:name] || uri.host,
      fn ->
        timed(fn elapsed ->
          timeout = options[:timeout_ms] || 5000

          task =
            Task.async(fn ->
              Req.get(url, retry: false, decode_body: false, receive_timeout: timeout)
            end)

          case Task.yield(task, timeout) || Task.shutdown(task, :brutal_kill) do
            {:ok, {:ok, %{status: code}}} -> http_status(code, elapsed.(), options)
            {:ok, {:error, %{reason: :timeout}}} -> down("Request timed out.")
            {:ok, {:error, error}} -> down("fetch failed: " <> Exception.message(error))
            nil -> down("Request timed out.")
          end
        end)
      end,
      options[:category] || "external"
    )
  end

  defp http_status(code, ms, options) do
    valid =
      if options[:expected_status] in [0, nil],
        do: code in 200..299,
        else: code == options[:expected_status]

    threshold = options[:degraded_threshold_ms]

    cond do
      !valid ->
        down("HTTP #{code} response.")

      threshold not in [0, nil] and ms > threshold ->
        %{
          status: "degraded",
          latencyMs: ms,
          message: "Response time #{ms}ms exceeded threshold #{threshold}ms."
        }

      true ->
        %{status: "operational"}
    end
  end
end

defmodule Molecule.Monitoring.Default do
  use Agent
  @behaviour Molecule.Monitoring
  alias Molecule.Bond

  def start_link(opts) do
    Agent.start_link(
      fn -> {[], nil, Keyword.get(opts, :check_timeout_ms, 10000)} end,
      Keyword.take(opts, [:name])
    )
  end

  @impl true
  def register(pid, check) do
    Agent.update(pid, fn {checks, last, t} ->
      {List.keystore(checks, check.name, 0, {check.name, check}), last, t}
    end)
  end

  @impl true
  def deregister(pid, name) do
    Agent.get_and_update(pid, fn {checks, last, t} ->
      {List.keymember?(checks, name, 0), {List.keydelete(checks, name, 0), last, t}}
    end)
  end

  @impl true
  def get_registered_checks(pid),
    do: Agent.get(pid, fn {checks, _, _} -> Enum.map(checks, &elem(&1, 0)) end)

  @impl true
  def get_latest(pid), do: Agent.get(pid, &elem(&1, 1))
  defp now, do: DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()

  defp run(check) do
    check.check.()
  rescue
    e -> %{status: "down", message: Exception.message(e)}
  catch
    _, reason -> %{status: "down", message: inspect(reason)}
  end

  @impl true
  def run_all(pid) do
    {checks, _, timeout} = Agent.get(pid, & &1)
    timestamp = now()

    tasks =
      for {_, c} <- checks,
          do:
            Task.async(fn ->
              start = System.monotonic_time(:millisecond)
              result = run(c)
              Map.put_new(result, :latencyMs, System.monotonic_time(:millisecond) - start)
            end)

    rows =
      for {{name, c}, {task, outcome}} <- Enum.zip(checks, Task.yield_many(tasks, timeout)) do
        result =
          case outcome || Task.shutdown(task, :brutal_kill) do
            {:ok, row} ->
              row

            nil ->
              %{
                status: "down",
                message: "Check timed out after #{timeout}ms.",
                latencyMs: timeout
              }
          end

        Map.merge(result, %{name: name, category: c.category, checkedAt: timestamp})
      end

    status =
      Enum.find(~w(down degraded), "operational", fn status ->
        Enum.any?(rows, &(&1.status == status))
      end)

    report = %{checks: Map.new(rows, &{&1.name, &1}), timestamp: timestamp, status: status}
    previous = Agent.get_and_update(pid, fn {list, old, t} -> {old, {list, report, t}} end)
    logger = Bond.get_logger()

    for row <- rows do
      old = get_in(previous, [:checks, row.name, :status])

      cond do
        row.status in ["degraded", "down"] ->
          level = if old == row.status, do: :debug, else: :warn

          logger[level].(
            "Health check '#{row.name}' is #{row.status}: #{row[:message] || "no details"}"
          )

        old && old != row.status ->
          logger.info.("Health check '#{row.name}' recovered (was #{old}, now operational)")

        true ->
          :ok
      end
    end

    logger.debug.("Health checks completed: #{status} (#{length(rows)} checks)")
    report
  end
end
