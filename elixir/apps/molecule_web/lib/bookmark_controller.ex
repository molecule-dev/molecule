defmodule MoleculeWeb.BookmarkController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Bookmarks
  alias Molecule.Resource.{Route, Schema}
  @text {:string, 1, 255}
  @fields [{"resourceType", @text}, {"resourceId", @text}, {"folder", {:optional, @text}}]
  @failures %{
    create: {"create", "add bookmark"},
    del: {"delete", "remove bookmark"},
    folders: {"folders", "list bookmark folders"},
    check: {"check", "check bookmark"},
    list: {"list", "list bookmarks"}
  }
  def action(conn, _) do
    action = action_name(conn)
    handle(action, conn, conn.assigns.user.id)
  rescue
    _ ->
      {key, operation} = Map.fetch!(@failures, action_name(conn))
      Route.send_error(conn, 500, "bookmark.error.#{key}Failed", "Failed to " <> operation)
  end

  defp handle(:create, conn, uid) do
    case Schema.parse(@fields, conn.body_params) do
      {:ok, p} ->
        conn
        |> put_status(201)
        |> json(Bookmarks.add(uid, p["resourceType"], p["resourceId"], p["folder"]))

      {:error, issues} ->
        Route.send_validation_error(conn, "bookmark.error.validationFailed", issues)
    end
  end

  defp handle(:folders, conn, uid), do: json(conn, %{folders: Bookmarks.folders(uid)})

  defp handle(:list, conn, uid) do
    opts = Molecule.Resource.Page.options(conn.query_params)
    json(conn, Bookmarks.list(uid, opts))
  end

  defp handle(method, conn, uid) do
    type = conn.path_params["resourceType"]
    id = conn.path_params["resourceId"]

    cond do
      type in [nil, ""] or id in [nil, ""] ->
        Route.send_error(
          conn,
          400,
          "bookmark.error.missingResource",
          "Resource type and ID are required"
        )

      method == :check ->
        json(conn, %{bookmarked: Bookmarks.bookmarked?(uid, type, id)})

      method == :del ->
        Bookmarks.remove(uid, type, id)
        send_resp(conn, 204, "")
    end
  end
end
