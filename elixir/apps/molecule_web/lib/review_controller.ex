defmodule MoleculeWeb.ReviewController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Reviews
  alias Molecule.Resource.{Route, Schema, Page}

  @fields [
    {"rating", {:integer, 1, 5}},
    {"title", {:string, 1, 200}},
    {"body", {:string, 1, 10000}}
  ]
  @schemas %{create: @fields, update: Schema.partial(@fields)}
  @failures %{
    create: {"create", "create review"},
    del: {"delete", "delete review"},
    read: {"read", "read review"},
    update: {"update", "update review"},
    list: {"list", "list reviews"},
    rating: {"rating", "get rating statistics"},
    helpful: {"helpful", "mark review as helpful"}
  }
  def action(conn, _) do
    action = action_name(conn)
    uid = if conn.assigns[:user], do: conn.assigns.user.id
    type = conn.path_params["resourceType"]
    target = conn.path_params["resourceId"]
    id = conn.path_params["id"]

    case action do
      :list ->
        json(conn, Reviews.list(type, target, Page.options(conn.query_params)))

      :rating ->
        json(conn, Reviews.average(type, target))

      :read ->
        if row = Reviews.get(id), do: json(conn, row), else: Route.send_not_found(conn)

      :del ->
        if Reviews.delete(id, uid), do: send_resp(conn, 204, ""), else: Route.send_not_found(conn)

      :helpful ->
        Reviews.helpful(id, uid)
        send_resp(conn, 204, "")

      _ ->
        case Schema.parse(@schemas[action], conn.body_params) do
          {:error, issues} ->
            Route.send_validation_error(conn, "review.error.validationFailed", issues)

          {:ok, data} when action == :create ->
            conn |> put_status(201) |> json(Reviews.create(type, target, uid, data))

          {:ok, data} ->
            if row = Reviews.update(id, uid, data),
              do: json(conn, row),
              else: Route.send_not_found(conn)
        end
    end
  rescue
    _ ->
      {key, operation} = Map.fetch!(@failures, action_name(conn))
      Route.send_error(conn, 500, "review.error.#{key}Failed", "Failed to " <> operation)
  end
end
