defmodule Molecule.Lifecycle do
  @moduledoc "Queue checks and hooks across provider changes. Cancellation is idempotent."
  use Agent
  alias Molecule.Bond
  @key "process-lifecycle"
  @kinds [:readiness, :liveness, :shutdown, :warmup, :drain]
  @callback register(term(), atom(), map()) :: (-> term())
  @callback run(term(), atom(), list()) :: term()
  def start_link(_), do: Agent.start_link(fn -> [] end, name: __MODULE__)
  def has_provider?, do: Bond.bonded?(@key)

  def provider!,
    do:
      Bond.get(@key) ||
        raise(
          ArgumentError,
          "No process-lifecycle provider set. Bond one (e.g. @molecule/api-process-lifecycle-express) at startup."
        )

  def set_provider(module, opts) do
    :global.trans({__MODULE__, self()}, fn ->
      Bond.bond(@key, {module, opts})
      items = Agent.get(__MODULE__, & &1)

      updated =
        for kind <- @kinds,
            {id, ^kind, item, _} <- items,
            do: {id, kind, item, module.register(opts, kind, item)}

      Agent.update(__MODULE__, fn _ -> updated end)
    end)
  end

  def reset_registrations, do: Agent.update(__MODULE__, fn _ -> [] end)

  def register(kind, item) when kind in @kinds do
    id = make_ref()

    :global.trans({__MODULE__, self()}, fn ->
      cancel =
        if has_provider?() do
          {module, opts} = provider!()
          module.register(opts, kind, item)
        end

      Agent.update(__MODULE__, &(&1 ++ [{id, kind, item, cancel}]))
    end)

    fn ->
      :global.trans({__MODULE__, self()}, fn ->
        record = Agent.get_and_update(__MODULE__, &(List.keytake(&1, id, 0) || {nil, &1}))

        case record do
          {_, _, _, cancel} when is_function(cancel) -> cancel.()
          _ -> :ok
        end
      end)
    end
  end

  defp dispatch(op, args) do
    {module, opts} = provider!()
    module.run(opts, op, args)
  end

  for op <- [
        :ready,
        :live,
        :draining?,
        :begin_request,
        :in_flight_requests,
        :run_warmup,
        :warm?,
        :mark_ready,
        :state
      ] do
    def unquote(op)(), do: dispatch(unquote(op), [])
  end

  for op <- [:start_draining, :run_drain_hooks, :run_shutdown_hooks] do
    def unquote(op)(reason \\ nil), do: dispatch(unquote(op), [reason])
  end

  def wait_for_requests_to_drain(ms), do: dispatch(:wait_for_requests_to_drain, [ms])
end

defmodule Molecule.Lifecycle.OTP do
  @moduledoc "Readiness, liveness and ordered graceful shutdown for OTP applications."
  use Agent
  @behaviour Molecule.Lifecycle
  defp now, do: System.monotonic_time(:millisecond)

  def start_link(opts) do
    Agent.start_link(
      fn ->
        %{
          phase: "starting",
          start: now(),
          requests: MapSet.new(),
          reason: nil,
          steps: %{},
          reports: %{},
          passes: 0,
          required: max(1, opts[:consecutive_passes] || 2)
        }
      end,
      Keyword.take(opts, [:name])
    )
  end

  @impl true
  def run(server, op, args), do: apply(__MODULE__, op, [server | args])
  @impl true
  def register(server, kind, item) do
    id = make_ref()

    Agent.update(server, fn s ->
      steps = Map.get(s.steps, kind, [])

      next =
        case Enum.find_index(steps, fn {_, entry} -> entry.name == item.name end) do
          nil -> steps ++ [{id, item}]
          index when kind in [:shutdown, :drain] -> List.delete_at(steps, index) ++ [{id, item}]
          index -> List.replace_at(steps, index, {id, item})
        end

      %{s | steps: Map.put(s.steps, kind, next)}
    end)

    fn ->
      Agent.update(server, fn s -> update_in(s, [:steps, kind], &List.keydelete(&1, id, 0)) end)
    end
  end

  def state(pid), do: Agent.get(pid, & &1.phase)
  def warm?(pid), do: Agent.get(pid, &Map.has_key?(&1.reports, :warmup))
  def draining?(pid), do: state(pid) in ["draining", "stopped"]

  def start_draining(pid, reason) do
    Agent.update(pid, fn
      %{phase: "stopped"} = s -> s
      s -> %{s | phase: "draining", reason: reason || s.reason}
    end)
  end

  def begin_request(pid) do
    id = make_ref()
    Agent.update(pid, &%{&1 | requests: MapSet.put(&1.requests, id)})
    fn -> Agent.update(pid, &%{&1 | requests: MapSet.delete(&1.requests, id)}) end
  end

  def in_flight_requests(pid), do: Agent.get(pid, &MapSet.size(&1.requests))
  def wait_for_requests_to_drain(pid, ms), do: wait(pid, now() + ms)

  defp wait(pid, until) do
    cond do
      in_flight_requests(pid) == 0 ->
        true

      now() >= until ->
        false

      true ->
        Process.sleep(5)
        wait(pid, until)
    end
  end

  def mark_ready(pid) do
    Agent.update(pid, fn
      %{phase: "starting"} = s -> %{s | phase: "ready"}
      s -> s
    end)

    run_warmup(pid)
    :ok
  end

  defp items(pid, kind),
    do: Agent.get(pid, fn s -> Enum.map(s.steps[kind] || [], &elem(&1, 1)) end)

  defp execute(item, kind, reason) do
    start = now()
    check = kind in [:readiness, :liveness]

    timeout =
      item[:timeout_ms] || if(check, do: 2000, else: if(kind == :warmup, do: 45000, else: 10000))

    key = if check, do: :detail, else: :error

    task =
      Task.async(fn ->
        try do
          result =
            cond do
              check -> item.check.()
              kind == :drain -> item.run.(reason)
              true -> item.run.()
            end

          case result do
            %{ok: ok} = v when check -> Map.put(Map.take(v, [:detail]), :ok, ok == true)
            false when check -> %{ok: false}
            _ -> %{ok: true}
          end
        rescue
          e -> %{key => Exception.message(e), ok: false}
        catch
          _, error -> %{key => inspect(error), ok: false}
        end
      end)

    result =
      case Task.yield(task, if(timeout > 0, do: timeout, else: :infinity)) do
        {:ok, result} ->
          result

        nil ->
          Task.shutdown(task, :brutal_kill)
          %{key => "timed out after #{timeout}ms", ok: false, timedOut: true}
      end

    report = Map.merge(result, %{name: item.name, durationMs: now() - start})
    if check, do: Map.put(report, :critical, Map.get(item, :critical, true)), else: report
  end

  defp parallel(pid, kind) do
    items(pid, kind)
    |> Task.async_stream(&execute(&1, kind, nil), timeout: :infinity)
    |> Enum.map(fn {:ok, r} -> r end)
  end

  defp passed?(checks), do: Enum.all?(checks, &(&1.ok or !&1.critical))

  def live(pid) do
    checks = parallel(pid, :liveness)

    Agent.get(pid, fn s ->
      %{
        live: s.phase != "stopped" and passed?(checks),
        state: s.phase,
        uptimeMs: now() - s.start,
        checks: checks
      }
    end)
  end

  def ready(pid) do
    checks = if draining?(pid), do: [], else: parallel(pid, :readiness)

    Agent.get_and_update(pid, fn s ->
      warm = Map.has_key?(s.reports, :warmup)
      passes = if s.phase == "ready" and warm and passed?(checks), do: s.passes + 1, else: 0
      draining = s.phase in ["draining", "stopped"]

      report = %{
        ready: passes >= s.required,
        state: s.phase,
        draining: draining,
        warm: warm,
        inFlightRequests: MapSet.size(s.requests),
        checks: if(draining, do: [], else: checks)
      }

      {report, %{s | passes: passes}}
    end)
  end

  defp once(pid, kind, fun) do
    :global.trans({{__MODULE__, pid, kind}, self()}, fn ->
      case Agent.get(pid, & &1.reports[kind]) do
        nil ->
          report = fun.()
          Agent.update(pid, &put_in(&1, [:reports, kind], report))
          report

        report ->
          report
      end
    end)
  end

  def run_warmup(pid) do
    once(pid, :warmup, fn ->
      start = now()
      steps = parallel(pid, :warmup)
      %{ok: Enum.all?(steps, & &1.ok), durationMs: now() - start, steps: steps}
    end)
  end

  defp ordered(pid, kind, reason),
    do:
      items(pid, kind) |> Enum.sort_by(&(&1[:order] || 0)) |> Enum.map(&execute(&1, kind, reason))

  def run_drain_hooks(pid, reason), do: once(pid, :drain, fn -> ordered(pid, :drain, reason) end)

  def run_shutdown_hooks(pid, reason) do
    once(pid, :shutdown, fn ->
      start = now()
      count = in_flight_requests(pid)
      start_draining(pid, reason)
      reports = ordered(pid, :shutdown, nil)
      reason = Agent.get_and_update(pid, &{&1.reason, %{&1 | phase: "stopped"}})

      report = %{
        state: "stopped",
        durationMs: now() - start,
        inFlightAtStart: count,
        hooks: reports
      }

      if reason, do: Map.put(report, :reason, reason), else: report
    end)
  end
end
