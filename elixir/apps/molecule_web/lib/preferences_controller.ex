defmodule MoleculeWeb.PreferencesController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.NotificationPreferences, as: Preferences
  alias Molecule.Resource.Route

  def get(conn, _) do
    json(conn, %{preferences: Preferences.get_preferences(conn.assigns.user.id)})
  rescue
    _ ->
      Route.send_error(
        conn,
        500,
        "notificationsPreferences.error.loadFailed",
        "Failed to load notification preferences"
      )
  end

  def update(conn, _) do
    if Preferences.valid?(conn.body_params) do
      json(conn, %{
        preferences: Preferences.update_preferences(conn.assigns.user.id, conn.body_params)
      })
    else
      Route.send_error(
        conn,
        400,
        "notificationsPreferences.error.validationFailed",
        "Invalid notification preferences payload"
      )
    end
  rescue
    _ ->
      Route.send_error(
        conn,
        500,
        "notificationsPreferences.error.updateFailed",
        "Failed to update notification preferences"
      )
  end
end
