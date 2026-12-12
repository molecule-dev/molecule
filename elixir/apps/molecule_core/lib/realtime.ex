defmodule Molecule.Realtime do
  @moduledoc "Singleton realtime dispatch. Buffer handlers until the transport attaches."
  use Agent
  require Logger
  alias Molecule.Bond
  @events [:connection, :disconnection, :message, :join_request]
  @callback on(term(), atom(), function()) :: term()
  @callback create_room(term(), String.t(), map()) :: map()
  @callback join_room(term(), String.t(), String.t()) :: term()
  @callback leave_room(term(), String.t(), String.t()) :: term()
  @callback broadcast(term(), String.t(), String.t(), term()) :: term()
  @callback send_to(term(), String.t(), String.t(), term()) :: term()
  @callback get_presence(term(), String.t()) :: list()
  @callback get_rooms(term()) :: list()
  @callback close(term()) :: term()

  def start_link(_), do: Agent.start_link(fn -> %{} end, name: __MODULE__)
  def has_provider?, do: Bond.bonded?("realtime")

  def get_provider,
    do:
      Bond.get("realtime") ||
        raise(
          ArgumentError,
          "Realtime provider not configured. Bond one first using bond('realtime', provider)."
        )

  def set_provider(provider) do
    pending =
      Agent.get_and_update(__MODULE__, fn pending ->
        Bond.bond("realtime", provider)
        {pending, %{}}
      end)

    for event <- @events,
        handler <- Enum.reverse(Map.get(pending, event, [])),
        do: attach(provider, event, handler)

    :ok
  end

  defp register(event, handler) do
    provider =
      Agent.get_and_update(__MODULE__, fn pending ->
        if provider = Bond.get("realtime"),
          do: {provider, pending},
          else: {nil, Map.update(pending, event, [handler], &[handler | &1])}
      end)

    if provider, do: attach(provider, event, handler), else: :ok
  end

  defp attach({mod, config}, event, handler) do
    case mod.on(config, event, handler) do
      :unsupported when event == :join_request ->
        Logger.warning(
          "Realtime provider does not implement onJoinRequest — a registered join guard cannot be enforced. If the transport supports client-initiated room joins they will be default-allowed."
        )

      other ->
        other
    end
  end

  for event <- @events do
    def unquote(:"on_#{event}")(handler), do: register(unquote(event), handler)
  end

  def create_room(name), do: create_room(name, %{})

  for {name, n} <- [
        create_room: 2,
        join_room: 2,
        leave_room: 2,
        broadcast: 3,
        send_to: 3,
        get_presence: 1,
        get_rooms: 0,
        close: 0
      ] do
    args = Macro.generate_arguments(n, __MODULE__)

    def unquote(name)(unquote_splicing(args)) do
      {mod, config} = get_provider()
      apply(mod, unquote(name), [config, unquote_splicing(args)])
    end
  end
end
