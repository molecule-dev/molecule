defmodule MoleculeWeb.FollowController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Follows
  alias Molecule.Resource.{Route, Page}

  @failures %{
    create: {"create", "follow"},
    del: {"delete", "unfollow"},
    following: {"following", "list following"},
    check: {"check", "check follow status"},
    list: {"list", "list followers"}
  }
  def action(conn, _) do
    action = action_name(conn)
    uid = if action != :list, do: conn.assigns.user.id
    type = conn.path_params["targetType"]
    id = conn.path_params["targetId"]

    cond do
      action == :following ->
        json(conn, Follows.following(uid, Page.options(conn.query_params)))

      type in [nil, ""] or id in [nil, ""] ->
        Route.send_error(
          conn,
          400,
          "follow.error.missingTarget",
          "Target type and ID are required"
        )

      action == :check ->
        json(conn, %{following: Follows.following?(uid, type, id)})

      action == :list ->
        json(conn, Follows.followers(type, id, Page.options(conn.query_params)))

      action == :create ->
        conn |> put_status(201) |> json(Follows.follow(uid, type, id))

      action == :del ->
        Follows.unfollow(uid, type, id)
        send_resp(conn, 204, "")
    end
  rescue
    _ ->
      {key, operation} = Map.fetch!(@failures, action_name(conn))
      Route.send_error(conn, 500, "follow.error.#{key}Failed", "Failed to " <> operation)
  end
end
