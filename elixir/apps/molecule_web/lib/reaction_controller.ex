defmodule MoleculeWeb.ReactionController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Reactions
  alias Molecule.Resource.{Route, Schema}
  alias MoleculeWeb.Security

  @failures %{
    create: {"create", "add reaction"},
    del: {"delete", "remove reaction"},
    list: {"list", "get reactions"}
  }
  def action(conn, _) do
    action = action_name(conn)
    uid = Security.viewer(conn)
    type = conn.path_params["resourceType"]
    id = conn.path_params["resourceId"]

    cond do
      action == :create ->
        case Schema.parse([{"type", {:string, 1, 50}}], conn.body_params) do
          {:error, issues} ->
            Route.send_validation_error(conn, "reaction.error.validationFailed", issues)

          {:ok, data} ->
            case Reactions.add(type, id, uid, data["type"]) do
              :denied -> Route.send_not_found(conn)
              reaction -> conn |> put_status(201) |> json(reaction)
            end
        end

      not Reactions.allowed?(type, id, :read, uid) ->
        Route.send_not_found(conn)

      action == :list ->
        json(conn, Reactions.summary(type, id, uid))

      action == :del ->
        Reactions.remove(type, id, uid, conn.query_params["type"])
        send_resp(conn, 204, "")
    end
  rescue
    _ ->
      {key, operation} = Map.fetch!(@failures, action_name(conn))
      Route.send_error(conn, 500, "reaction.error.#{key}Failed", "Failed to " <> operation)
  end
end
