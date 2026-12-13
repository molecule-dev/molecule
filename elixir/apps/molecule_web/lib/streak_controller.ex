defmodule MoleculeWeb.StreakController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Streak
  alias Molecule.Resource.Route

  def action(conn, _) do
    uid = conn.assigns.user.id
    kind = conn.path_params["activityKind"]

    if kind in [nil, ""] do
      Route.send_error(conn, 400, "streak.error.missingActivityKind", "activity_kind is required")
    else
      data =
        case action_name(conn) do
          :read -> Streak.get_streak(uid, kind)
          :record -> Streak.record_activity(uid, Streak.resolve_config(uid, kind))
          :freeze -> Streak.consume_freeze(uid, Streak.resolve_config(uid, kind))
        end

      json(conn, data)
    end
  rescue
    _ ->
      op = action_name(conn)

      msg = %{
        read: "Failed to read streak",
        record: "Failed to record streak activity",
        freeze: "Failed to consume streak freeze"
      }

      Route.send_error(conn, 500, "streak.error.#{op}Failed", msg[op])
  end
end
