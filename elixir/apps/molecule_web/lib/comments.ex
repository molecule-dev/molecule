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
