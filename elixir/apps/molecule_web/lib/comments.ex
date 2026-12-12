defmodule MoleculeWeb.CommentController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Comment
  plug(:load when action in [:show, :edit, :remove])
  plug(:validate when action in [:create, :edit])

  defp load(conn, _) do
    case Comment.get(conn.assigns.user.id, conn.path_params["id"]) do
      nil -> conn |> send_resp(404, "") |> halt()
      comment -> assign(conn, :comment, comment)
    end
  end

  defp validate(conn, _) do
    body = conn.body_params["body"]

    if is_binary(body) and byte_size(body) <= 10000 and String.trim(body) != "" do
      assign(conn, :body, body)
    else
      conn |> send_resp(400, "") |> halt()
    end
  end

  defp render_comment(conn, c),
    do:
      json(conn, %{
        id: c.id,
        body: c.body,
        userId: c.user_id,
        createdAt: c.inserted_at,
        updatedAt: c.updated_at
      })

  def create(conn, %{"target" => target}) do
    uid = conn.assigns.user.id

    conn =
      Molecule.RateLimit.call(conn,
        key_prefix: "comments:",
        key: uid,
        max: 100,
        window_ms: 60_000
      )

    if conn.halted do
      conn
    else
      render_comment(put_status(conn, 201), Comment.create(uid, target, conn.assigns.body))
    end
  end

  def show(conn, _), do: render_comment(conn, conn.assigns.comment)

  def edit(conn, _),
    do: render_comment(conn, Comment.update(conn.assigns.comment, conn.assigns.body))

  def remove(conn, _) do
    Comment.delete(conn.assigns.comment)
    send_resp(conn, 204, "")
  end

  def count(conn, %{"target" => target}),
    do: json(conn, %{count: Comment.count(conn.assigns.user.id, target)})
end

defmodule MoleculeWeb.RealtimeController do
  use Phoenix.Controller, formats: [:json]

  def open(conn, _),
    do:
      WebSockAdapter.upgrade(conn, MoleculeWeb.Realtime, conn.assigns.user.id,
        timeout: 60_000,
        max_frame_size: 16_384
      )
end

defmodule MoleculeWeb.Realtime do
  @behaviour WebSock
  @impl true
  def init(uid), do: {:ok, %{uid: uid, room: nil}}
  @impl true
  def handle_in({data, [opcode: :text]}, %{room: nil} = state) do
    case Jason.decode(data) do
      {:ok, %{"event" => "molecule:join", "data" => %{"room" => room}}}
      when is_binary(room) and byte_size(room) in 1..128 ->
        if Regex.match?(~r/^[a-zA-Z0-9_-]+$/, room) do
          Registry.register(MoleculeWeb.Rooms, room, state.uid)
          notify(room)
          {:push, frame("molecule:joined", %{room: room}), %{state | room: room}}
        else
          {:push, frame("molecule:join-denied", %{room: room}), state}
        end

      _ ->
        {:stop, :normal, state}
    end
  end

  def handle_in(_, state), do: {:stop, :normal, state}
  @impl true
  def handle_info(:presence, %{room: room} = state) do
    members =
      Registry.lookup(MoleculeWeb.Rooms, room) |> Enum.map(fn {_, uid} -> %{userId: uid} end)

    {:push, frame("molecule:presence", %{room: room, presence: members}), state}
  end

  @impl true
  def terminate(_, %{room: nil}), do: :ok

  def terminate(_, %{room: room}) do
    Registry.unregister(MoleculeWeb.Rooms, room)
    notify(room)
  end

  defp notify(room),
    do:
      Registry.dispatch(MoleculeWeb.Rooms, room, fn entries ->
        Enum.each(entries, fn {pid, _} -> send(pid, :presence) end)
      end)

  defp frame(event, data), do: {:text, Jason.encode!(%{event: event, data: data})}
end
