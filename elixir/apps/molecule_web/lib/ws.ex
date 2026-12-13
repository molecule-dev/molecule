defmodule MoleculeWeb.WS do
  @moduledoc "WebSock transport with managed rooms and guarded client-initiated rooms."
  use GenServer
  @behaviour Molecule.Realtime
  alias Molecule.Realtime

  def start_link(opts) do
    with {:ok, pid} <- GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name])) do
      if opts[:default] && !Realtime.has_provider?(),
        do: Realtime.set_provider({__MODULE__, opts[:name]})

      {:ok, pid}
    end
  end

  defp empty, do: %{clients: %{}, rooms: [], protocol: [], listeners: %{}, count: 0}
  @impl GenServer
  def init(_), do: {:ok, empty()}

  @impl GenServer
  def handle_call({:change, fun}, _, state) do
    {reply, next} = fun.(state)
    {:reply, reply, next}
  end

  @impl GenServer
  def handle_info({:DOWN, _, :process, pid, _}, state) do
    case Enum.find(state.clients, fn {_, p} -> p == pid end) do
      nil ->
        {:noreply, state}

      {id, _} ->
        {handlers, next} = remove(state, id)
        Task.start(fn -> Enum.each(handlers, & &1.(id, "close:1006")) end)
        {:noreply, next}
    end
  end

  defp change(server, fun) do
    case GenServer.call(server, {:change, fun}) do
      {:error, message} -> raise ArgumentError, message
      value -> value
    end
  end

  defp read(server, fun), do: change(server, fn s -> {fun.(s), s} end)
  defp listeners(s, event), do: Map.get(s.listeners, event, [])
  @impl Molecule.Realtime
  def on(server, event, fun),
    do:
      change(server, fn s ->
        {:ok, put_in(s, [:listeners, event], listeners(s, event) ++ [fun])}
      end)

  defp room(id, name, options), do: %{id: id, name: name, options: options, presence: []}

  defp public(room) do
    result = %{id: room.id, name: room.name, clients: Enum.map(room.presence, & &1.clientId)}

    if room.options["metadata"],
      do: Map.put(result, :metadata, room.options["metadata"]),
      else: result
  end

  defp find(rooms, id), do: Enum.find(rooms, &(&1.id == id))

  defp replace(rooms, room),
    do: Enum.map(rooms, fn r -> if r.id == room.id, do: room, else: r end)

  defp missing(id), do: {:error, ~s(Room "#{id}" does not exist)}
  defp member?(room, id), do: Enum.any?(room.presence, &(&1.clientId == id))

  defp add(room, id),
    do: %{room | presence: room.presence ++ [%{clientId: id, joinedAt: DateTime.utc_now()}]}

  defp drop(room, id), do: %{room | presence: Enum.reject(room.presence, &(&1.clientId == id))}
  @impl Molecule.Realtime
  def create_room(server, name, options) do
    change(server, fn s ->
      n = s.count + 1
      r = room("room_#{n}", name, options)
      {public(r), %{s | rooms: s.rooms ++ [r], count: n}}
    end)
  end

  @impl Molecule.Realtime
  def join_room(server, id, client) do
    change(server, fn s ->
      r = find(s.rooms, id)
      limit = r && r.options["maxClients"]

      cond do
        !r ->
          {missing(id), s}

        is_number(limit) and limit != 0 and length(r.presence) >= limit ->
          {{:error, "Room \"#{id}\" is full (max #{limit})"}, s}

        member?(r, client) ->
          {:ok, s}

        true ->
          {:ok, %{s | rooms: replace(s.rooms, add(r, client))}}
      end
    end)
  end

  @impl Molecule.Realtime
  def leave_room(server, id, client) do
    change(server, fn s ->
      r = find(s.rooms, id)

      cond do
        !r ->
          {missing(id), s}

        !member?(r, client) ->
          {:ok, s}

        length(r.presence) == 1 && !r.options["persistent"] ->
          {:ok, %{s | rooms: List.delete(s.rooms, r)}}

        true ->
          {:ok, %{s | rooms: replace(s.rooms, drop(r, client))}}
      end
    end)
  end

  @impl Molecule.Realtime
  def get_rooms(server), do: read(server, fn s -> Enum.map(s.rooms ++ s.protocol, &public/1) end)

  defp lookup(server, id, fun),
    do:
      read(server, fn s ->
        if r = find(s.rooms ++ s.protocol, id), do: fun.(s, r), else: missing(id)
      end)

  @impl Molecule.Realtime
  def get_presence(server, id), do: lookup(server, id, fn _, r -> r.presence end)

  defp deliver(s, id, event, data) do
    if pid = s.clients[id] do
      send(pid, {:frame, event, data})
      :ok
    else
      {:error, ~s(Client "#{id}" is not connected)}
    end
  end

  defp publish(s, r, event, data),
    do: Enum.each(r.presence, &deliver(s, &1.clientId, event, data))

  @impl Molecule.Realtime
  def broadcast(server, id, event, data),
    do: lookup(server, id, fn s, r -> publish(s, r, event, data) end)

  @impl Molecule.Realtime
  def send_to(server, id, event, data), do: read(server, &deliver(&1, id, event, data))
  @impl Molecule.Realtime
  def close(server),
    do:
      change(server, fn s ->
        Enum.each(s.clients, fn {_, p} -> send(p, :close) end)
        {:ok, empty()}
      end)

  def connect(server, meta) do
    id = Ecto.UUID.generate()
    pid = self()

    handlers =
      change(server, fn s ->
        Process.monitor(pid)
        {listeners(s, :connection), put_in(s, [:clients, id], pid)}
      end)

    Enum.each(handlers, & &1.(id, meta))
    id
  end

  defp notify(s, r) do
    presence = Enum.map(r.presence, &Map.take(&1, [:clientId]))
    publish(s, r, "molecule:presence", %{room: r.id, presence: presence})
  end

  defp leave(s, room, id) do
    if member?(room, id) do
      r = drop(room, id)
      notify(s, r)
      rooms = if r.presence == [], do: List.delete(s.protocol, room), else: replace(s.protocol, r)
      %{s | protocol: rooms}
    else
      s
    end
  end

  defp remove(s, id) do
    s = Enum.reduce(s.protocol, s, fn r, state -> leave(state, r, id) end)

    {listeners(s, :disconnection),
     %{s | clients: Map.delete(s.clients, id), rooms: Enum.map(s.rooms, &drop(&1, id))}}
  end

  def disconnect(server, id, reason) do
    handlers = change(server, fn s -> if s.clients[id], do: remove(s, id), else: {[], s} end)
    Enum.each(handlers, & &1.(id, reason))
  end

  defp guard(handlers, request) do
    unless authorized?(request) and Enum.all?(handlers, & &1.(request)), do: "denied"
  catch
    _, _ -> "guard error"
  end

  # Persistent room channels must never accept a guessed name as authorization.
  defp authorized?(%{room: "realtime-rooms:" <> id} = request) do
    if user = request[:userId] do
      Molecule.RealtimeRooms.assert_can_act(id, user)
      true
    else
      false
    end
  rescue
    Molecule.RealtimeRooms.Error -> false
  end

  defp authorized?(_), do: true

  defp join(server, id, name, attrs) do
    reason =
      if is_binary(name) and name != "",
        do:
          guard(
            read(server, &listeners(&1, :join_request)),
            Map.merge(attrs, %{clientId: id, room: name})
          ),
        else: "invalid payload"

    if reason do
      send_to(server, id, "molecule:join-denied", %{
        room: if(is_binary(name), do: name, else: ""),
        reason: reason
      })
    else
      change(server, fn s ->
        deliver(s, id, "molecule:joined", %{room: name})
        r = find(s.protocol, name)

        cond do
          r && member?(r, id) ->
            {:ok, s}

          true ->
            updated = add(r || room(name, name, %{}), id)
            notify(s, updated)
            rooms = if r, do: replace(s.protocol, updated), else: s.protocol ++ [updated]
            {:ok, %{s | protocol: rooms}}
        end
      end)
    end
  end

  def input(server, id, attrs, payload) when is_map(payload) do
    event = Map.get(payload, "event", "message")
    data = payload["data"]
    room = if is_map(data), do: data["room"]

    cond do
      !is_binary(event) or event == "" or !(is_nil(payload["room"]) or is_binary(payload["room"])) ->
        :ok

      event == "molecule:join" ->
        join(server, id, room, attrs)

      event == "molecule:leave" and is_binary(room) and room != "" ->
        change(server, fn s ->
          deliver(s, id, "molecule:left", %{room: room})
          {:ok, if(r = find(s.protocol, room), do: leave(s, r, id), else: s)}
        end)

      event == "molecule:room-send" and is_binary(room) and room != "" and
        is_binary(data["event"]) and
          data["event"] != "" ->
        message(server, id, room, data["event"], data["data"], true)

      String.starts_with?(event, "molecule:") ->
        :ok

      true ->
        message(server, id, payload["room"], event, data, false)
    end
  end

  def input(_, _, _, _), do: :ok

  defp message(server, id, target, event, data, protocol) do
    calls =
      read(server, fn s ->
        rooms = if protocol, do: s.protocol, else: s.rooms ++ s.protocol

        for r <- rooms,
            target in [nil, "", r.id],
            member?(r, id),
            handler <- listeners(s, :message),
            do: {handler, r.id}
      end)

    Enum.each(calls, fn {fun, room} -> fun.(room, id, event, data) end)
  end
end

defmodule MoleculeWeb.RealtimeController do
  use Phoenix.Controller, formats: [:json]

  def open(conn, _) do
    {mod, server} = Molecule.Realtime.get_provider()

    attrs = %{
      auth: conn.query_params,
      headers: Map.new(conn.req_headers),
      deviceId: conn.assigns.device.id,
      userId: conn.assigns.user.id
    }

    meta = %{remoteAddress: to_string(:inet.ntoa(conn.remote_ip))}

    if Code.ensure_loaded?(mod) and function_exported?(mod, :connect, 2) do
      WebSockAdapter.upgrade(conn, MoleculeWeb.Realtime, {mod, server, attrs, meta},
        timeout: 60_000,
        max_frame_size: 1_048_576
      )
    else
      send_resp(conn, 503, "")
    end
  end
end

defmodule MoleculeWeb.Realtime do
  @behaviour WebSock
  @impl true
  def init({mod, server, attrs, meta}) do
    if attrs[:deviceId], do: Molecule.Devices.watch(attrs.deviceId)
    {:ok, {mod, server, attrs, mod.connect(server, meta)}}
  end

  @impl true
  def handle_in({data, _}, {mod, server, attrs, id} = state) do
    case Jason.decode(data) do
      {:ok, input} -> mod.input(server, id, attrs, input)
      _ -> :ok
    end

    {:ok, state}
  end

  @impl true
  def handle_info({:frame, event, data}, state),
    do: {:push, {:text, Jason.encode!(%{event: event, data: data})}, state}

  def handle_info({:recheck_device, device}, state) do
    if Molecule.Devices.exists?(device), do: {:ok, state}, else: {:stop, :normal, state}
  end

  def handle_info(:close, state), do: {:stop, :normal, state}
  @impl true
  def terminate(reason, {mod, server, _, id}) do
    code =
      case reason do
        :normal -> 1000
        {:remote, code, _} -> code
        _ -> 1006
      end

    mod.disconnect(server, id, "close:#{code}")
  end
end
