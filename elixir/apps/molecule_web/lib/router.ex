defmodule MoleculeWeb.Router do
  use Phoenix.Router

  pipeline :api do
    plug(:accepts, ["json"])
    plug(:put_secure_browser_headers)
  end

  scope "/" do
    pipe_through(:api)
    get("/health", MoleculeWeb.HealthController, :show)
  end
end

defmodule MoleculeWeb.HealthController do
  use Phoenix.Controller, formats: [:json]
  def show(conn, _), do: json(conn, %{status: "ok"})
end

defmodule MoleculeWeb.ErrorJSON do
  def render(template, _), do: %{error: Phoenix.Controller.status_message_from_template(template)}
end

defmodule MoleculeWeb.Endpoint do
  use Phoenix.Endpoint, otp_app: :molecule_web
  plug(Plug.RequestId)
  plug(Plug.Parsers, parsers: [:urlencoded, :multipart, :json], json_decoder: Jason)
  plug(MoleculeWeb.Router)
end
