defmodule MoleculeWeb.CommentController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Comments
  alias Molecule.Resource
  alias Molecule.Resource.{Route, Schema}
  alias MoleculeWeb.Security
  @body {"body", {:trim, {:string, 1, 10000}}}
  @create [
    @body,
    {"parentId", {:optional, :uuid}},
    {"authorName", {:optional, {:trim, {:string, 1, 120}}}}
  ]
  @failures %{
    create: {"create", "create comment"},
    edit: {"update", "update comment"},
    remove: {"delete", "delete comment"},
    show: {"read", "read comment"},
    list: {"list", "list comments"},
    count: {"count", "count comments"},
    replies: {"replies", "list replies"}
  }
  plug(:limit when action in [:create, :edit, :remove])

  defp limit(conn, _) do
    scope = if action_name(conn) == :create, do: "comment:create", else: "comment:mutate"
    Route.rate_limit(conn, scope, conn.assigns.user.id)
  end

  defp viewer(%{assigns: %{user: user}}), do: user.id

  defp viewer(conn) do
    conn = fetch_cookies(conn)

    token =
      case get_req_header(conn, "authorization") do
        ["Bearer " <> token] -> token
        ["Token " <> token] -> token
        _ -> conn.req_cookies[Security.cookie(conn)]
      end

    case Molecule.Accounts.authenticate(token) do
      {:ok, user, _, _} -> user.id
      _ -> nil
    end
  end

  def action(conn, _) do
    action = action_name(conn)
    uid = viewer(conn)

    if action in [:create, :list, :count] do
      type = Resource.query_string(conn.path_params["resourceType"])
      id = Resource.query_string(conn.path_params["resourceId"])

      cond do
        !id or !type or not Regex.match?(~r/^[a-z][a-z0-9_-]{0,63}$/i, type) ->
          Route.send_error(
            conn,
            400,
            "comment.error.missingResource",
            "Resource type and ID are required"
          )

        action == :create ->
          validate(conn, @create, fn data ->
            conn |> put_status(201) |> json(Comments.create(type, id, uid, data))
          end)

        not Comments.allowed?(type, id, :read, uid) ->
          Route.send_not_found(conn)

        action == :count ->
          json(conn, %{count: Comments.count(type, id)})

        true ->
          json(conn, Comments.list(type, id, page(conn)))
      end
    else
      id = Resource.query_string(conn.path_params["id"])

      cond do
        !id ->
          Route.send_error(conn, 400, "comment.error.missingId", "Comment ID is required")

        action == :edit ->
          validate(conn, [@body], fn data -> handle(conn, action, uid, id, data) end)

        true ->
          handle(conn, action, uid, id, nil)
      end
    end
  rescue
    Comments.AccessError ->
      Route.send_not_found(conn)

    _ ->
      {key, operation} = Map.fetch!(@failures, action_name(conn))
      Route.send_error(conn, 500, "comment.error.#{key}Failed", "Failed to " <> operation)
  end

  defp page(conn), do: Resource.Page.options(conn.query_params) |> Map.take(["limit", "offset"])

  defp validate(conn, fields, fun) do
    case Schema.parse(fields, conn.body_params) do
      {:ok, data} ->
        fun.(data)

      {:error, issues} ->
        Route.send_validation_error(conn, "comment.error.validationFailed", issues)
    end
  end

  defp handle(conn, action, uid, id, data) do
    row = Comments.get(id)

    cond do
      !row or not Comments.allowed?(row["resourceType"], row["resourceId"], :read, uid) ->
        Route.send_not_found(conn)

      action == :show ->
        json(conn, row)

      action == :replies ->
        json(conn, Comments.replies(id, page(conn)))

      action == :edit ->
        if updated = Comments.update(id, uid, data["body"]),
          do: json(conn, updated),
          else: Route.send_not_found(conn)

      Comments.delete(id, uid) ->
        send_resp(conn, 204, "")

      true ->
        Route.send_not_found(conn)
    end
  end
end
