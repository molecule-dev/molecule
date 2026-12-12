defmodule MoleculeWeb.Router do
  use Phoenix.Router
  import MoleculeWeb.Security, only: [auth: 2, origin: 2]

  pipeline :api do
    plug(:accepts, ["json"])
    plug(:put_secure_browser_headers)
    plug(:origin)
  end

  pipeline :authenticated do
    plug(:auth)
  end

  scope "/api", MoleculeWeb do
    pipe_through(:api)
    post("/users", AccountController, :register)
    post("/users/log-in", AccountController, :login)
  end

  scope "/api", MoleculeWeb do
    pipe_through([:api, :authenticated])
    get("/realtime", RealtimeController, :open)
    post("/project/:target/comments", CommentController, :create)
    get("/project/:target/comments/count", CommentController, :count)
    get("/comments/:id", CommentController, :show)
    put("/comments/:id", CommentController, :edit)
    delete("/comments/:id", CommentController, :remove)
    get("/ai/models", ModelController, :list)
    get("/users/me", AccountController, :me)
    post("/users/logout", AccountController, :logout)
    patch("/users/:id", AccountController, :update)
    patch("/users/:id/password", AccountController, :password)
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

defmodule MoleculeWeb.ModelController do
  use Phoenix.Controller, formats: [:json]

  def list(conn, _) do
    now = DateTime.utc_now()
    providers = Molecule.Bond.get_all("ai") |> Map.keys()
    models = Molecule.Models.available(providers) |> Enum.map(&Molecule.Models.effective(&1, now))
    json(conn, %{models: models})
  end
end
