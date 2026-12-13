defmodule MoleculeWeb.DeviceController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.{Devices, Push}
  alias Molecule.Resource.Route

  def public_key(conn, _) do
    case Push.get_provider() do
      {mod, _} when is_atom(mod) ->
        if Code.ensure_loaded?(mod) and function_exported?(mod, :get_public_key, 1) do
          case Push.fetch_public_key() do
            key when is_binary(key) and key != "" -> json(conn, %{publicKey: key})
            _ -> error(conn, 503, "pushNotConfigured")
          end
        else
          error(conn, 404, "pushNotConfigured")
        end

      _ ->
        error(conn, 404, "pushNotConfigured")
    end
  catch
    _, _ -> error(conn, 503, "pushNotConfigured")
  end

  def list(conn, _) do
    json(conn, Devices.query(conn.assigns.user.id, conn.assigns.device.id, conn.query_params))
  rescue
    _ -> error(conn, 400, "badRequest")
  end

  def read(conn, _), do: owned(conn, fn d -> json(conn, %{props: Devices.public(d)}) end)

  def update(conn, _) do
    owned(conn, fn d ->
      case Devices.update(d, conn.body_params) do
        :invalid -> error(conn, 400, "badRequest")
        :missing -> error(conn, 404, "notFound")
        props -> json(conn, %{props: props})
      end
    end)
  end

  def delete(conn, _) do
    owned(conn, fn d ->
      if Devices.remove_owned(d),
        do: json(conn, %{props: %{id: d.id}}),
        else: error(conn, 404, "notFound")
    end)
  end

  defp owned(conn, fun) do
    if d = Devices.find(conn.assigns.user.id, conn.path_params["id"]) do
      fun.(d)
    else
      Route.send_error(conn, 403, "resource.error.unauthorized", "Unauthorized.")
    end
  rescue
    _ -> error(conn, 400, "badRequest")
  end

  defp error(conn, status, reason) do
    key = "device.error." <> reason

    Route.send_error(
      conn,
      status,
      key,
      Map.fetch!(Molecule.Locales.messages!("device", "en"), key)
    )
  end
end
