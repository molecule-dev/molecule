defmodule Molecule.Analytics do
  @moduledoc "Late-bound telemetry with bounded duplicate suppression for provider failures."
  alias Molecule.Bond
  use Agent
  @callback identify(term(), map()) :: term()
  @callback track(term(), map()) :: term()
  @callback page(term(), map()) :: term()
  @callback group(term(), String.t(), map() | nil) :: term()
  @callback reset(term()) :: term()
  @callback flush(term()) :: term()
  @optional_callbacks group: 3, reset: 1, flush: 1
  def start_link(_), do: Agent.start_link(fn -> {%{}, :queue.new()} end, name: __MODULE__)
  def reset_throttle, do: Agent.update(__MODULE__, fn _ -> {%{}, :queue.new()} end)
  def set_provider(provider), do: Bond.bond("analytics", provider)
  def has_provider?, do: Bond.bonded?("analytics")

  def get_provider,
    do:
      Bond.get("analytics") ||
        raise(ArgumentError, "Analytics provider not configured. Call setProvider() first.")

  def identify(user), do: invoke(:identify, [user])
  def track(event), do: invoke(:track, [event])
  def page(view), do: invoke(:page, [view])
  def group(id, traits \\ nil), do: invoke(:group, [id, traits])
  def reset, do: invoke(:reset, [])
  def flush, do: invoke(:flush, [])

  defp invoke(op, args) do
    {mod, options} = get_provider()

    cond do
      Code.ensure_loaded?(mod) and function_exported?(mod, op, length(args) + 1) ->
        apply(mod, op, [options | args])

      op == :group ->
        raise ArgumentError, "Analytics provider does not support group()."

      op in [:reset, :flush] ->
        :ok

      true ->
        raise ArgumentError, "Missing analytics operation #{op}"
    end
  end

  defp admit?(key, now) do
    Agent.get_and_update(__MODULE__, fn {seen, order} = state ->
      case seen[key] do
        t when is_integer(t) and now - t < 30000 ->
          {false, state}

        _ ->
          {seen, order} =
            if map_size(seen) >= 5000 do
              current = Map.reject(seen, fn {_, t} -> now - t >= 30000 end)
              queue = :queue.filter(&Map.has_key?(current, &1), order)

              if map_size(current) >= 5000 do
                {{:value, oldest}, rest} = :queue.out(queue)
                {Map.delete(current, oldest), rest}
              else
                {current, queue}
              end
            else
              state
            end

          queue = if Map.has_key?(seen, key), do: order, else: :queue.in(key, order)
          {true, {Map.put(seen, key, now), queue}}
      end
    end)
  end

  def track_bond_failure(args, now \\ System.monotonic_time(:millisecond)) do
    if has_provider?() do
      {name, message} = describe(args[:error])
      key = Enum.join([args.bond, args.operation, name], "|")

      if admit?(key, now) do
        properties =
          %{bond: args.bond, operation: args.operation, errorName: name}
          |> include(:message, message)
          |> include(:detail, args[:detail])

        {mod, opts} = get_provider()

        Task.Supervisor.start_child(Molecule.Analytics.Tasks, fn ->
          try do
            mod.track(opts, %{name: "bond.failure", properties: properties})
          rescue
            _ -> :ok
          end
        end)
      end
    end

    :ok
  rescue
    _ -> :ok
  end

  defp include(fields, _, v) when v in [nil, ""], do: fields
  defp include(fields, key, v), do: Map.put(fields, key, String.slice(v, 0, 500))
  defp describe(nil), do: {"unknown", nil}
  defp describe(""), do: {"unknown", nil}
  defp describe(s) when is_binary(s), do: {"string", s}

  defp describe(%{__exception__: true} = e),
    do: {List.last(Module.split(e.__struct__)), Exception.message(e)}

  defp describe(value) do
    name = if is_map(value), do: value[:name] || value["name"]

    text =
      case Jason.encode(value) do
        {:ok, json} -> json
        _ -> "[unserializable thrown value]"
      end

    {if(is_binary(name) and name != "", do: name, else: "unknown"), text}
  end
end

defmodule Molecule.Analytics.HTTP do
  @behaviour Molecule.Analytics
  for kind <- [:identify, :track, :page] do
    @impl true
    def unquote(kind)(opts, event), do: emit(opts, unquote(kind), event)
  end

  @impl true
  def group(opts, id, traits),
    do:
      emit(
        opts,
        :group,
        if(is_nil(traits), do: %{groupId: id}, else: %{groupId: id, traits: traits})
      )

  defp emit(opts, kind, event) do
    url = opts[:url] || System.get_env("MOLECULE_ANALYTICS_URL")

    if url not in [nil, ""] do
      payload = %{
        kind: kind,
        source: opts[:source] || "unknown",
        sentAt: DateTime.utc_now(:millisecond),
        event: event
      }

      case Molecule.Services.request(opts,
             method: :post,
             url: url,
             json: payload,
             receive_timeout: opts[:timeout_ms] || 5000
           ) do
        {:ok, _} -> :ok
        {:error, {:http, status}} -> report(opts, "analytics endpoint responded #{status}")
        {:error, _} -> report(opts, "fetch failed")
      end
    end

    :ok
  end

  defp report(opts, msg),
    do: if(opts[:on_error], do: opts[:on_error].(RuntimeError.exception(msg)))
end
