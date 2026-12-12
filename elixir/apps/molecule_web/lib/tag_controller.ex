defmodule MoleculeWeb.TagController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Tags
  alias Molecule.Resource.Route

  @failures %{
    create: {"create", "create tag"},
    update: {"update", "update tag"},
    del: {"delete", "delete tag"},
    list: {"list", "list tags"},
    read: {"read", "read tag"},
    popular: {"popular", "fetch popular tags"},
    resources: {"getBySlug", "get resources by tag"},
    add: {"add", "add tag to resource"},
    remove: {"remove", "remove tag from resource"}
  }
  def action(conn, _) do
    action = action_name(conn)
    uid = if conn.assigns[:user], do: conn.assigns.user.id
    type = conn.path_params["resourceType"]
    target = conn.path_params["resourceId"]
    id = conn.path_params["id"]
    tag = conn.body_params["tagId"]
    claims = Map.put(conn.assigns[:session_claims] || %{}, "userId", uid)

    cond do
      action in [:create, :update, :del] and not Tags.admin?(claims) ->
        Route.send_error(conn, 403, "tag.error.forbidden", "Admin access required to manage tags")

      action in [:add, :remove] and not Tags.authorized?(type, target, uid) ->
        missing(conn)

      action == :list ->
        json(conn, Tags.list())

      action == :popular ->
        json(conn, Tags.popular(limit(conn.query_params["limit"])))

      action == :read ->
        respond(conn, Tags.get(id))

      action == :resources ->
        respond(conn, Tags.resources(conn.path_params["slug"], conn.query_params["resourceType"]))

      action == :create ->
        case Tags.create(conn.body_params) do
          :required ->
            Route.send_error(conn, 400, "tag.error.nameRequired", "Tag name is required")

          :invalid ->
            Route.send_error(conn, 400, "tag.error.invalidName", "Tag name is invalid")

          row ->
            json(put_status(conn, 201), row)
        end

      action == :update ->
        respond(conn, Tags.update(id, conn.body_params))

      action == :del ->
        if Tags.delete(id), do: send_resp(conn, 204, ""), else: missing(conn)

      action == :add and tag in [nil, "", false, 0] ->
        Route.send_error(conn, 400, "tag.error.tagIdRequired", "tagId is required")

      action == :add ->
        case Tags.add(type, target, tag) do
          nil -> missing(conn)
          {status, row} -> json(put_status(conn, status), row)
        end

      action == :remove ->
        if Tags.remove(type, target, conn.path_params["tagId"]),
          do: send_resp(conn, 204, ""),
          else:
            Route.send_error(
              conn,
              404,
              "tag.error.associationNotFound",
              "Tag association not found"
            )
    end
  rescue
    _ ->
      {key, label} = Map.fetch!(@failures, action_name(conn))
      Route.send_error(conn, 500, "tag.error.#{key}Failed", "Failed to " <> label)
  end

  defp missing(conn), do: Route.send_error(conn, 404, "tag.error.notFound", "Tag not found")
  defp respond(conn, nil), do: missing(conn)
  defp respond(conn, row), do: json(conn, row)

  defp limit(raw) do
    case Integer.parse(String.trim(raw || "")) do
      {n, ""} when n != 0 -> min(100, max(1, n))
      _ -> 20
    end
  end
end
