defmodule MoleculeWeb.NotificationController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.NotificationCenter, as: Center

  defp number(s) when is_binary(s) and s != "" do
    case Molecule.Config.number(s) do
      n when is_number(n) -> trunc(n)
      _ -> nil
    end
  end

  defp number(_), do: nil

  defp query(params) do
    limit = number(params["limit"])
    offset = number(params["offset"])

    %{
      "limit" => if(limit, do: max(1, min(500, limit))),
      "offset" => if(offset, do: max(0, offset)),
      "type" => params["type"],
      "read" => if(Map.has_key?(params, "read"), do: params["read"] == "true")
    }
  end

  def action(conn, _) do
    uid = conn.assigns.user.id
    id = conn.path_params["id"]

    case action_name(conn) do
      :list ->
        json(conn, Center.get_all(uid, query(conn.query_params)))

      :unread ->
        json(conn, %{count: Center.get_unread_count(uid)})

      :preferences ->
        json(conn, Center.get_preferences(uid))

      :update ->
        Center.set_preferences(uid, conn.body_params)
        send_resp(conn, 204, "")

      :all ->
        Center.mark_all_read(uid)
        send_resp(conn, 204, "")

      :read ->
        respond(conn, Center.mark_read(uid, id))

      :delete ->
        respond(conn, Center.delete_notification(uid, id))
    end
  end

  defp respond(conn, true), do: send_resp(conn, 204, "")
  defp respond(conn, false), do: json(put_status(conn, 404), %{error: "Not Found"})
end
