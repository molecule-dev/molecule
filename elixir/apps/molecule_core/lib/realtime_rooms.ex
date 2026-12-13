defmodule Molecule.Database.RoomMigration do
  use Ecto.Migration

  def change do
    create table(:realtime_rooms, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:kind, :string, null: false)
      add(:owner_id, :string, null: false)
      add(:capacity, :integer)
      add(:join_code, :string)
      add(:is_public, :boolean, null: false)
      add(:created_at, :utc_datetime_usec, null: false)
    end

    create table(:realtime_room_members, primary_key: false) do
      add(:room_id, references(:realtime_rooms, type: :string, on_delete: :delete_all),
        primary_key: true
      )

      add(:user_id, :string, primary_key: true)
      add(:role, :string, null: false)
      add(:joined_at, :utc_datetime_usec, null: false)
    end
  end
end

defmodule Molecule.RealtimeRooms do
  @moduledoc "Persistent room membership, capacity and host authorization across realtime transports."
  import Ecto.Query
  import Molecule.Database, only: [repo: 0]
  alias Molecule.Realtime

  defmodule Room do
    use Ecto.Schema
    @primary_key {:id, :string, autogenerate: false}
    schema "realtime_rooms" do
      field(:kind, :string)
      field(:ownerId, :string, source: :owner_id)
      field(:capacity, :integer)
      field(:joinCode, :string, source: :join_code, redact: true)
      field(:isPublic, :boolean, source: :is_public)
      field(:createdAt, :utc_datetime_usec, source: :created_at)
    end
  end

  defmodule Member do
    use Ecto.Schema
    @primary_key false
    schema "realtime_room_members" do
      field(:roomId, :string, source: :room_id, primary_key: true)
      field(:userId, :string, source: :user_id, primary_key: true)
      field(:role, :string)
      field(:joinedAt, :utc_datetime_usec, source: :joined_at)
    end
  end

  defmodule Error do
    defexception [:name, :message, :roomId, :userId, :requiredRole, :capacity]
  end

  defp props(row),
    do:
      row |> Map.from_struct() |> Map.delete(:__meta__) |> Map.reject(fn {_, v} -> is_nil(v) end)

  def channel_for(id), do: "realtime-rooms:" <> id

  defp insert(id, user, role, time),
    do: repo().insert!(%Member{roomId: id, userId: user, role: role, joinedAt: time}) |> props()

  def create_room(opts) do
    if opts[:capacity] && opts.capacity < 1,
      do: raise(ArgumentError, "Room capacity must be >= 1, got #{opts.capacity}")

    now = DateTime.utc_now()

    room = %Room{
      id: opts[:id] || Ecto.UUID.generate(),
      ownerId: opts.ownerId,
      kind: opts.kind,
      capacity: opts[:capacity],
      joinCode: opts[:joinCode],
      isPublic: opts[:joinCode] in [nil, ""] and opts[:isPublic] != false,
      createdAt: now
    }

    {:ok, result} =
      repo().transaction(fn ->
        r = repo().insert!(room)
        insert(r.id, r.ownerId, "host", now)
        props(r)
      end)

    result
  end

  def close_room(id) do
    repo().delete_all(from(r in Room, where: r.id == ^id))
    :ok
  end

  defp member(id, user), do: repo().get_by(Member, roomId: id, userId: user)

  def join_room(id, user, code \\ nil) do
    {:ok, result} =
      repo().transaction(fn ->
        source =
          if repo().__adapter__() == Ecto.Adapters.SQLite3,
            do: Room,
            else: from(r in Room, lock: "FOR UPDATE")

        r =
          repo().get(source, id) ||
            raise Error, name: "RoomNotFoundError", roomId: id, message: "Room not found: #{id}"

        if r.joinCode not in [nil, ""] and
             !(is_binary(code) and Plug.Crypto.secure_compare(r.joinCode, code)),
           do:
             raise(Error,
               name: "InvalidJoinCodeError",
               roomId: id,
               message: "Invalid join code for room #{id}"
             )

        if existing = member(id, user) do
          props(existing)
        else
          if r.capacity &&
               repo().aggregate(from(m in Member, where: m.roomId == ^id), :count) >= r.capacity,
             do:
               raise(Error,
                 name: "RoomCapacityExceededError",
                 roomId: id,
                 capacity: r.capacity,
                 message: "Room #{id} is at capacity (#{r.capacity})"
               )

          insert(id, user, "guest", DateTime.utc_now())
        end
      end)

    result
  end

  def leave_room(id, user) do
    repo().delete_all(from(m in Member, where: m.roomId == ^id and m.userId == ^user))
    :ok
  end

  def list_members(id),
    do:
      repo().all(from(m in Member, where: m.roomId == ^id, order_by: m.joinedAt))
      |> Enum.map(&props/1)

  def assert_can_act(id, user, role \\ nil) do
    row = member(id, user)

    unless row && (role != "host" or row.role == "host") do
      message =
        if role,
          do: "User #{user} is not authorised as #{role} on room #{id}",
          else: "User #{user} is not a member of room #{id}"

      raise Error,
        name: "UnauthorizedRoomActionError",
        message: message,
        roomId: id,
        userId: user,
        requiredRole: role
    end

    props(row)
  end

  def broadcast(id, event) do
    at = event[:sentAt] || DateTime.utc_now()

    Realtime.broadcast(channel_for(id), event.kind, %{
      roomId: id,
      payload: event.payload,
      sentAt: DateTime.to_iso8601(DateTime.truncate(at, :millisecond))
    })

    %{roomId: id, kind: event.kind, payload: event.payload, sentAt: at}
  end

  def subscribe(id, handler) do
    key = {id, handler}

    first =
      Agent.get_and_update(__MODULE__, fn subs ->
        {subs == nil, Enum.uniq((subs || []) ++ [key])}
      end)

    if first, do: Realtime.on_message(&dispatch/4)
    fn -> Agent.update(__MODULE__, &List.delete(&1, key)) end
  end

  defp dispatch("realtime-rooms:" <> id, _, kind, data) do
    payload = if is_map(data), do: Map.get(data, "payload", data), else: data

    at =
      case is_map(data) && data["sentAt"] do
        %DateTime{} = dt ->
          dt

        date when is_binary(date) ->
          case DateTime.from_iso8601(date) do
            {:ok, dt, _} -> dt
            _ -> nil
          end

        _ ->
          DateTime.utc_now()
      end

    for {^id, fun} <- Agent.get(__MODULE__, & &1),
        do: fun.(%{roomId: id, kind: kind, payload: payload, sentAt: at})
  end

  defp dispatch(_, _, _, _), do: :ok
end
