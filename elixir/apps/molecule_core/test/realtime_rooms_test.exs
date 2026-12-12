defmodule Molecule.RealtimeRoomsTest do
  use ExUnit.Case
  alias Molecule.{Realtime, RealtimeRooms, Bond}
  def on(_, :message, fun), do: Process.put(:handler, fun)

  def broadcast(_, channel, kind, data) do
    send(self(), {:event, [channel, kind, data]})
    Process.get(:handler).(channel, "id", kind, Jason.decode!(Jason.encode!(data)))
  end

  defp normalize(:ok), do: nil
  defp normalize(%DateTime{}), do: true
  defp normalize(values) when is_list(values), do: Enum.map(values, &normalize/1)

  defp normalize(data) when is_map(data),
    do: Map.new(data, fn {k, v} -> {to_string(k), normalize(v)} end)

  defp normalize(other), do: other

  defp invoke([name | params]) do
    Code.ensure_loaded!(RealtimeRooms)
    Code.ensure_loaded!(RealtimeRooms.Room)

    params =
      Enum.map(params, fn
        arg when is_map(arg) -> Map.new(arg, fn {k, v} -> {String.to_existing_atom(k), v} end)
        other -> other
      end)

    apply(RealtimeRooms, String.to_existing_atom(Macro.underscore(name)), params) |> normalize()
  rescue
    e in RealtimeRooms.Error -> %{"name" => e.name, "error" => e.message}
    e in ArgumentError -> %{"name" => "Error", "error" => e.message}
  end

  test "published room roles, admission, transport subscriptions and cleanup" do
    id = Ecto.UUID.generate()
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/rooms.mjs", __DIR__), id])
    ref = Jason.decode!(raw)
    original = Bond.get("realtime")

    on_exit(fn ->
      if original, do: Realtime.set_provider(original), else: Bond.unbond("realtime")
    end)

    Realtime.set_provider({__MODULE__, self()})
    assert length(ref["calls"]) == length(ref["results"])

    for {args, expected} <- Enum.zip(ref["calls"], ref["results"]) do
      assert invoke(args) == expected
    end

    unsubscribe = RealtimeRooms.subscribe(id, fn e -> send(self(), {:event, e}) end)
    data = %{kind: "notice", payload: %{ok: true}, sentAt: ~U[2026-01-02 03:04:05.000Z]}
    send(self(), {:event, RealtimeRooms.broadcast(id, data)})
    unsubscribe.()
    RealtimeRooms.broadcast(id, data)

    for expected <- ref["events"] do
      assert_received {:event, e}
      assert Jason.decode!(Jason.encode!(e)) == expected
    end

    refute_received {:event, _}
  end

  test "concurrent room joins never exceed capacity" do
    %{id: id} = RealtimeRooms.create_room(%{kind: "test", ownerId: "owner", capacity: 3})

    try do
      results =
        Task.async_stream(
          1..8,
          fn i ->
            try do
              RealtimeRooms.join_room(id, to_string(i))
              :joined
            rescue
              e in RealtimeRooms.Error -> e.name
            end
          end,
          max_concurrency: 4
        )
        |> Enum.frequencies()

      assert results == %{{:ok, :joined} => 2, {:ok, "RoomCapacityExceededError"} => 6}
      assert length(RealtimeRooms.list_members(id)) == 3
    after
      RealtimeRooms.close_room(id)
    end
  end
end
