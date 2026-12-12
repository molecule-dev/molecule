defmodule MoleculeWeb.RealtimeTest do
  use ExUnit.Case
  alias Molecule.{Realtime, Bond}
  alias MoleculeWeb.WS

  setup do
    original = Bond.get("realtime")
    Bond.unbond("realtime")

    on_exit(fn ->
      if original, do: Realtime.set_provider(original), else: Bond.unbond("realtime")
    end)

    %{server: start_supervised!({WS, []})}
  end

  defp reference(name) do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/" <> name <> ".mjs", __DIR__)])
    Jason.decode!(raw)
  end

  def on(pid, event, _handler) do
    send(pid, {:on, event})
  end

  defp normalize(x), do: Jason.decode!(Jason.encode!(x))

  test "published realtime buffering, dispatch and managed WebSocket room contracts", %{
    server: server
  } do
    ref = reference("realtime")
    refute Realtime.has_provider?()
    assert_raise ArgumentError, ref["missing"], &Realtime.get_provider/0
    Realtime.on_message(fn -> :one end)
    Realtime.on_connection(fn -> :two end)
    Realtime.on_disconnection(fn -> :three end)
    Realtime.on_message(fn -> :four end)
    Realtime.on_join_request(fn -> true end)
    Realtime.set_provider({__MODULE__, self()})
    Realtime.on_connection(fn -> :five end)
    assert Realtime.has_provider?()
    {registrations, calls} = Enum.split(ref["calls"], 6)

    actual =
      for _ <- 1..6 do
        assert_received {:on, event}
        ["on" <> Macro.camelize(to_string(event)), "handler"]
      end

    assert actual == registrations
    Realtime.set_provider({WS, server})
    assert length(calls) == length(ref["results"])

    for {[name | args], expected} <- Enum.zip(calls, ref["results"]) do
      result =
        try do
          case apply(Realtime, String.to_existing_atom(Macro.underscore(name)), args) do
            :ok ->
              nil

            value when name == "getPresence" ->
              Enum.map(
                value,
                &%{clientId: &1.clientId, joinedAt: is_struct(&1.joinedAt, DateTime)}
              )

            value ->
              value
          end
        rescue
          e in ArgumentError -> %{error: e.message}
        end

      assert normalize(result) == expected
    end
  end

  test "published ws frames, authorization and membership filtering", %{server: server} do
    ref = reference("ws")
    Realtime.set_provider({WS, server})
    parent = self()
    Realtime.on_connection(fn client, _ -> send(parent, {:connected, client}) end)
    Realtime.on_disconnection(fn client, reason -> send(parent, {:gone, client, reason}) end)

    Realtime.on_join_request(fn req ->
      if req.room == "error", do: raise("guard")
      req.auth["test"] == "ok" and req.room != "private"
    end)

    Realtime.on_message(fn room, _, event, data ->
      send(parent, {:event, [room, event, data]})
    end)

    {:ok, {_, _, _, id} = state} =
      MoleculeWeb.Realtime.init({WS, server, %{auth: %{"test" => "ok"}}, %{}})

    assert_received {:connected, ^id}

    for input <- ref["inputs"] do
      assert {:ok, ^state} =
               MoleculeWeb.Realtime.handle_in({Jason.encode!(input), [opcode: :text]}, state)
    end

    for expected <- ref["frames"] do
      assert_received {:frame, _, _} = frame
      {:push, {:text, json}, ^state} = MoleculeWeb.Realtime.handle_info(frame, state)
      result = Jason.decode!(json)

      result =
        if result["event"] == "molecule:presence" do
          assert [%{"clientId" => ^id}] = result["data"]["presence"]
          put_in(result, ["data", "presence"], [%{"clientId" => byte_size(id) == 36}])
        else
          result
        end

      assert result == expected
    end

    for expected <- ref["events"] do
      assert_received {:event, actual}
      assert actual == expected
    end

    refute_received {:event, _}
    refute_received {:frame, _, _}
    assert [] == Realtime.get_rooms()
    Realtime.send_to(id, "direct", 1)
    assert_received {:frame, "direct", 1}
    MoleculeWeb.Realtime.terminate(:normal, state)
    assert_received {:gone, ^id, "close:1000"}
  end

  test "guard persistent channels and remove disconnected clients", %{server: server} do
    Realtime.set_provider({WS, server})
    %{id: id} = Molecule.RealtimeRooms.create_room(%{kind: "meeting", ownerId: "owner"})
    channel = Molecule.RealtimeRooms.channel_for(id)
    frame = %{"event" => "molecule:join", "data" => %{"room" => channel}}
    client = WS.connect(server, %{})

    try do
      WS.input(server, client, %{userId: "visitor"}, frame)
      assert_received {:frame, "molecule:join-denied", %{reason: "denied"}}
      WS.input(server, client, %{userId: "owner"}, frame)
      assert_received {:frame, "molecule:joined", _}
      assert_received {:frame, "molecule:presence", %{presence: [%{clientId: ^client}]}}
      parent = self()

      pid =
        spawn(fn ->
          second = WS.connect(server, %{})
          WS.input(server, second, %{userId: "owner"}, frame)
          send(parent, :ready)

          receive do
            :disconnect -> :ok
          end
        end)

      assert_receive :ready, 2000
      assert_receive {:frame, "molecule:presence", %{presence: [_, _]}}
      send(pid, :disconnect)
      assert_receive {:frame, "molecule:presence", %{presence: [%{clientId: ^client}]}}, 2000
      assert :ok = Realtime.broadcast(channel, "update", 42)
      assert_received {:frame, "update", 42}
    after
      Molecule.RealtimeRooms.close_room(id)
    end
  end
end
