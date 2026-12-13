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
  def run_warmup(opts) when is_map(opts) or is_list(opts), do: dispatch(:run_warmup, [opts])
  def mark_ready(opts) when is_map(opts) or is_list(opts), do: dispatch(:mark_ready, [opts])
  def mark_settled, do: dispatch(:mark_settled, [])
  def reset, do: dispatch(:reset, [])
end

defmodule Molecule.Lifecycle.OTP do
  @moduledoc "Readiness, liveness, warmup, event-driven drain waiters and ordered graceful shutdown for OTP applications."
  use Agent
  require Logger
  @behaviour Molecule.Lifecycle

  defp default_now, do: System.monotonic_time(:millisecond)
  defp now(s), do: s.now.()

  def start_link(opts) do
    clock = Keyword.get(opts, :now, &default_now/0)

    Agent.start_link(
      fn ->
        %{
          phase: "starting",
          start: clock.(),
          now: clock,
          generation: 0,
          requests: MapSet.new(),
          drain_waiters: [],
          reason: nil,
          steps: %{},
          reports: %{},
          passes: 0,
          required: max(1, opts[:consecutive_passes] || 2),
          default_check_timeout_ms: opts[:default_check_timeout_ms] || 2000,
          default_hook_timeout_ms: opts[:default_hook_timeout_ms] || 10_000,
          default_warmup_step_timeout_ms: opts[:default_warmup_step_timeout_ms] || 45_000,
          on_hook_error: opts[:on_hook_error]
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

    fn ->
      waiters =
        Agent.get_and_update(pid, fn s ->
          reqs = MapSet.delete(s.requests, id)

          if MapSet.size(reqs) == 0 and s.drain_waiters != [] do
            {s.drain_waiters, %{s | requests: reqs, drain_waiters: []}}
          else
            {[], %{s | requests: reqs}}
          end
        end)

      for {ref, waiter} <- waiters, do: send(waiter, {:molecule_drained, ref})
      :ok
    end
  end

  def in_flight_requests(pid), do: Agent.get(pid, &MapSet.size(&1.requests))

  def wait_for_requests_to_drain(pid, ms) do
    ref = make_ref()
    me = self()

    already_empty =
      Agent.get_and_update(pid, fn s ->
        if MapSet.size(s.requests) == 0 do
          {true, s}
        else
          {false, %{s | drain_waiters: [{ref, me} | s.drain_waiters]}}
        end
      end)

    if already_empty do
      true
    else
      timeout = max(0, trunc(ms))

      receive do
        {:molecule_drained, ^ref} -> true
      after
        timeout ->
          Agent.update(pid, fn s ->
            %{s | drain_waiters: Enum.reject(s.drain_waiters, &(elem(&1, 0) == ref))}
          end)

          in_flight_requests(pid) == 0
      end
    end
  end

  def mark_ready(pid, opts \\ []) do
    async =
      case opts do
        list when is_list(list) -> Keyword.get(list, :async, false)
        map when is_map(map) -> Map.get(map, :async, false)
        _ -> false
      end

    Agent.update(pid, fn
      %{phase: "starting"} = s -> %{s | phase: "ready"}
      s -> s
    end)

    if async do
      Task.start(fn -> run_warmup(pid) end)
    else
      run_warmup(pid)
    end

    :ok
  end

  def mark_settled(pid) do
    Agent.update(pid, fn s ->
      if Map.has_key?(s.reports, :warmup) do
        s
      else
        put_in(s, [:reports, :warmup], %{ok: true, durationMs: 0, steps: []})
      end
    end)

    :ok
  end

  def reset(pid) do
    Agent.update(pid, fn s ->
      %{
        s
        | phase: "starting",
          generation: s.generation + 1,
          reason: nil,
          reports: %{},
          passes: 0
      }
    end)

    :ok
  end

  defp items(pid, kind),
    do: Agent.get(pid, fn s -> Enum.map(s.steps[kind] || [], &elem(&1, 1)) end)

  defp execute(cfg, item, kind, reason) do
    start = now(cfg)
    check = kind in [:readiness, :liveness]

    default_timeout =
      cond do
        check -> cfg.default_check_timeout_ms
        kind == :warmup -> cfg.default_warmup_step_timeout_ms
        true -> cfg.default_hook_timeout_ms
      end

    timeout = item[:timeout_ms] || default_timeout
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

    if not result.ok and not check and is_function(cfg.on_hook_error, 3) do
      try do
        cfg.on_hook_error.(kind, item.name, result[:error])
      rescue
        _ -> :ok
      end
    end

    report = Map.merge(result, %{name: item.name, durationMs: now(cfg) - start})
    if check, do: Map.put(report, :critical, Map.get(item, :critical, true)), else: report
  end

  defp cfg(pid),
    do:
      Agent.get(pid, fn s ->
        Map.take(s, [
          :now,
          :default_check_timeout_ms,
          :default_hook_timeout_ms,
          :default_warmup_step_timeout_ms,
          :on_hook_error
        ])
      end)

  defp parallel(pid, kind, extra \\ []) do
    c = cfg(pid)
    list = items(pid, kind) ++ extra

    list
    |> Task.async_stream(&execute(c, &1, kind, nil), timeout: :infinity)
    |> Enum.map(fn {:ok, r} -> r end)
  end

  defp passed?(checks), do: Enum.all?(checks, &(&1.ok or !&1.critical))

  def live(pid) do
    checks = parallel(pid, :liveness)

    Agent.get(pid, fn s ->
      %{
        live: s.phase != "stopped" and passed?(checks),
        state: s.phase,
        uptimeMs: now(s) - s.start,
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
      {existing, gen} = Agent.get(pid, &{&1.reports[kind], &1.generation})

      case existing do
        nil ->
          report = fun.()

          Agent.update(pid, fn s ->
            if s.generation == gen, do: put_in(s, [:reports, kind], report), else: s
          end)

          report

        report ->
          report
      end
    end)
  end

  def run_warmup(pid, opts \\ %{}) do
    extra =
      case opts do
        %{extra_steps: steps} when is_list(steps) -> steps
        list when is_list(list) -> Keyword.get(list, :extra_steps, [])
        _ -> []
      end

    pass_timeout =
      case opts do
        %{timeout_ms: ms} when is_integer(ms) and ms > 0 -> ms
        list when is_list(list) -> Keyword.get(list, :timeout_ms)
        _ -> nil
      end

    once(pid, :warmup, fn ->
      c = cfg(pid)
      start = now(c)

      steps =
        if is_integer(pass_timeout) and pass_timeout > 0 do
          task = Task.async(fn -> parallel(pid, :warmup, extra) end)

          case Task.yield(task, pass_timeout) do
            {:ok, res} ->
              res

            nil ->
              Task.shutdown(task, :brutal_kill)

              [
                %{
                  name: "warmup",
                  ok: false,
                  error: "timed out after #{pass_timeout}ms",
                  timedOut: true,
                  durationMs: now(c) - start
                }
              ]
          end
        else
          parallel(pid, :warmup, extra)
        end

      %{ok: Enum.all?(steps, & &1.ok), durationMs: now(c) - start, steps: steps}
    end)
  end

  defp ordered(pid, kind, reason) do
    c = cfg(pid)

    items(pid, kind)
    |> Enum.sort_by(&(&1[:order] || 0))
    |> Enum.map(&execute(c, &1, kind, reason))
  end

  def run_drain_hooks(pid, reason), do: once(pid, :drain, fn -> ordered(pid, :drain, reason) end)

  def run_shutdown_hooks(pid, reason) do
    once(pid, :shutdown, fn ->
      c = cfg(pid)
      start = now(c)
      count = in_flight_requests(pid)
      start_draining(pid, reason)
      reports = ordered(pid, :shutdown, nil)
      reason = Agent.get_and_update(pid, &{&1.reason, %{&1 | phase: "stopped"}})

      report = %{
        state: "stopped",
        durationMs: now(c) - start,
        inFlightAtStart: count,
        hooks: reports
      }

      if reason, do: Map.put(report, :reason, reason), else: report
    end)
  end
end

defmodule Molecule.Lifecycle.Shutdown do
  @moduledoc "Graceful shutdown orchestrator and load-balancer flip-wait resolution."
  require Logger

  @healthcheck_margin_ms 2_000
  @default_drain_timeout_ms 25_000

  def read_lifecycle_number(key) do
    from_config =
      try do
        case Molecule.Bond.get("config") do
          nil ->
            nil

          {mod, opts} ->
            parse_number(mod.get(opts, key))

          mod when is_atom(mod) ->
            if function_exported?(mod, :get, 1), do: parse_number(mod.get(key)), else: nil

          _ ->
            nil
        end
      rescue
        _ -> nil
      end

    case from_config do
      nil -> parse_number(System.get_env(key))
      num -> num
    end
  end

  def resolve_lifecycle_number(key, fallback) do
    case read_lifecycle_number(key) do
      nil -> fallback
      num -> num
    end
  end

  defp parse_number(nil), do: nil
  defp parse_number(v) when is_integer(v), do: v
  defp parse_number(v) when is_float(v), do: if(trunc(v) == v, do: trunc(v), else: v)

  defp parse_number(v) when is_binary(v) do
    trimmed = String.trim(v)

    if trimmed == "" do
      nil
    else
      case Float.parse(trimmed) do
        {n, ""} -> if trunc(n) == n, do: trunc(n), else: n
        _ -> nil
      end
    end
  end

  defp parse_number(_), do: nil

  def resolve_healthcheck_declaration do
    interval = read_lifecycle_number("LB_HEALTHCHECK_INTERVAL_MS")
    timeout = read_lifecycle_number("LB_HEALTHCHECK_TIMEOUT_MS")

    %{}
    |> then(fn m -> if interval != nil, do: Map.put(m, :interval_ms, interval), else: m end)
    |> then(fn m -> if timeout != nil, do: Map.put(m, :timeout_ms, timeout), else: m end)
  end

  def derived_flip_wait_ms(%{interval_ms: interval} = decl) when is_number(interval) do
    3 * interval + (decl[:timeout_ms] || 0) + @healthcheck_margin_ms
  end

  def derived_flip_wait_ms(_), do: 0

  def resolve_flip_wait_ms(opts \\ %{}) do
    cond do
      opts[:flip_wait_ms] != nil ->
        opts[:flip_wait_ms]

      (explicit = read_lifecycle_number("SHUTDOWN_LB_FLIP_WAIT_MS")) != nil ->
        explicit

      (derived = derived_flip_wait_ms(opts[:declaration] || resolve_healthcheck_declaration())) >
          0 ->
        derived

      System.get_env("NODE_ENV") == "production" ->
        5_000

      true ->
        0
    end
  end

  def check_healthcheck_consistency(%{
        declaration: %{interval_ms: interval} = decl,
        flip_wait_ms: flip
      })
      when is_number(interval) do
    timeout = decl[:timeout_ms] || 0
    required = 2 * interval + timeout

    if flip >= required do
      nil
    else
      recommended = 3 * interval + timeout + @healthcheck_margin_ms

      "Load-balancer health check mismatch: the check runs every #{interval}ms with a #{timeout}ms timeout, " <>
        "so the proxy needs at least #{required}ms (2 x interval + timeout) to observe two failed checks, " <>
        "but the shutdown flip window is only #{flip}ms. Requests will keep arriving after " <>
        "/health/ready turns 503 and be refused. Fix: set SHUTDOWN_LB_FLIP_WAIT_MS=#{recommended} " <>
        "(3 x interval + timeout + #{@healthcheck_margin_ms}ms margin), or unset LB_HEALTHCHECK_INTERVAL_MS."
    end
  end

  def check_healthcheck_consistency(_), do: nil

  def install_graceful_shutdown(opts) do
    provider = opts[:provider] || Molecule.Lifecycle.provider!()
    exit_fn = opts[:exit] || fn code -> System.halt(code) end
    server = opts[:server] || %{}
    warn_fn = opts[:warn] || fn msg -> Logger.warning("[lifecycle] #{msg}") end

    declaration = opts[:declaration] || resolve_healthcheck_declaration()

    flip_wait_ms =
      resolve_flip_wait_ms(%{flip_wait_ms: opts[:flip_wait_ms], declaration: declaration})

    warning =
      check_healthcheck_consistency(%{declaration: declaration, flip_wait_ms: flip_wait_ms})

    if warning, do: warn_fn.(warning)

    {:ok, flag} = Agent.start_link(fn -> %{stopping: false, uninstalled: false} end)

    stop = fn signal ->
      already =
        Agent.get_and_update(flag, fn
          %{stopping: true} = s -> {true, s}
          s -> {false, %{s | stopping: true}}
        end)

      if already do
        exit_fn.(1)
      else
        {mod, target} = provider

        drain_timeout =
          opts[:drain_timeout_ms] ||
            resolve_lifecycle_number("SHUTDOWN_TIMEOUT_MS", @default_drain_timeout_ms)

        mod.run(target, :start_draining, [signal])
        mod.run(target, :run_drain_hooks, [signal])
        if flip_wait_ms > 0, do: Process.sleep(trunc(flip_wait_ms))
        if is_function(server[:close_idle_connections], 0), do: server.close_idle_connections.()
        if is_function(server[:close], 0), do: server.close.()
        drained = mod.run(target, :wait_for_requests_to_drain, [drain_timeout])

        if not drained and is_function(server[:close_all_connections], 0),
          do: server.close_all_connections.()

        mod.run(target, :run_shutdown_hooks, [signal])
        exit_fn.(0)
      end
    end

    uninstall = fn ->
      if Process.alive?(flag) do
        Agent.update(flag, &%{&1 | uninstalled: true})
        Agent.stop(flag)
      end

      :ok
    end

    %{stop: stop, uninstall: uninstall, flip_wait_ms: flip_wait_ms, warning: warning}
  end
end
