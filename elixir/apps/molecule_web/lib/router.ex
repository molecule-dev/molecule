defmodule MoleculeWeb.Router do
  use Phoenix.Router
  import MoleculeWeb.Security, only: [auth: 2]

  pipeline :api do
    plug(:accepts, ["json"])
    plug(:put_secure_browser_headers)
  end

  pipeline :authenticated do
    plug(:auth)
  end

  pipeline :notification do
    plug(:auth, notification: true)
  end

  scope "/api", MoleculeWeb do
    pipe_through([:api, :notification])
    get("/notifications", NotificationController, :list)
    get("/notifications/unread-count", NotificationController, :unread)
    get("/notifications/preferences", NotificationController, :preferences)
    put("/notifications/preferences", NotificationController, :update)
    post("/notifications/:id/read", NotificationController, :read)
    post("/notifications/read-all", NotificationController, :all)
    delete("/notifications/:id", NotificationController, :delete)
  end

  scope "/api", MoleculeWeb do
    pipe_through(:api)
    get("/devices/push/public-key", DeviceController, :public_key)
    post("/users", AccountController, :register)
    post("/users/forgot-password", AccountController, :forgot)
    post("/users/reset-password", AccountController, :reset)
    post("/users/log-in", AccountController, :login)
    get("/users/oauth/:provider", OAuthController, :authorize)
    post("/users/log-in/oauth", OAuthController, :login)
    post("/users/payment-notification/:provider", UserPaymentController, :payment_notification)
  end

  scope "/api", MoleculeWeb do
    pipe_through([:api, :authenticated])
    post("/follow/:targetType/:targetId", FollowController, :create)
    delete("/follow/:targetType/:targetId", FollowController, :del)
    get("/follow/check/:targetType/:targetId", FollowController, :check)
    get("/following", FollowController, :following)
    post("/addresses", AddressController, :create)
    get("/addresses", AddressController, :list)
    get("/addresses/:id", AddressController, :read)
    patch("/addresses/:id", AddressController, :update)
    post("/addresses/:id/default", AddressController, :default)
    delete("/addresses/:id", AddressController, :del)
    post("/:resourceType/:resourceId/reactions", ReactionController, :create)
    delete("/:resourceType/:resourceId/reactions", ReactionController, :del)
    get("/streaks/:activityKind", StreakController, :read)
    post("/streaks/:activityKind", StreakController, :record)
    post("/streaks/:activityKind/freeze", StreakController, :freeze)
    get("/me/notification-preferences", PreferencesController, :get)
    put("/me/notification-preferences", PreferencesController, :update)
    get("/devices", DeviceController, :list)
    get("/devices/:id", DeviceController, :read)
    patch("/devices/:id", DeviceController, :update)
    delete("/devices/:id", DeviceController, :delete)
    post("/tags", TagController, :create)
    patch("/tags/:id", TagController, :update)
    delete("/tags/:id", TagController, :del)
    post("/:resourceType/:resourceId/tags", TagController, :add)
    delete("/:resourceType/:resourceId/tags/:tagId", TagController, :remove)
    post("/:resourceType/:resourceId/reviews", ReviewController, :create)
    put("/reviews/:id", ReviewController, :update)
    post("/reviews/:id/helpful", ReviewController, :helpful)
    delete("/reviews/:id", ReviewController, :del)
    post("/bookmarks", BookmarkController, :create)
    get("/bookmarks", BookmarkController, :list)
    get("/bookmarks/folders", BookmarkController, :folders)
    get("/bookmarks/check/:resourceType/:resourceId", BookmarkController, :check)
    delete("/bookmarks/:resourceType/:resourceId", BookmarkController, :del)
    get("/realtime", RealtimeController, :open)
    post("/:resourceType/:resourceId/comments", CommentController, :create)
    put("/comments/:id", CommentController, :edit)
    delete("/comments/:id", CommentController, :remove)
    get("/ai/models", ModelController, :list)
    get("/users/me", AccountController, :me)
    post("/users/logout", AccountController, :logout)
    get("/users/:id", AccountController, :read)
    delete("/users/:id", AccountController, :delete)
    patch("/users/:id", AccountController, :update)
    post("/users/:id/verify-two-factor", AccountController, :factor)
    patch("/users/:id/password", AccountController, :password)
    post("/users/:id/password", AccountController, :password)
    patch("/users/:id/plan", UserPaymentController, :update_plan)
    get("/users/:id/verify-payment/:provider", UserPaymentController, :verify_payment)
    post("/users/:id/verify-payment/:provider", UserPaymentController, :verify_payment)
    post("/users/:id/billing-portal/:provider", UserPaymentController, :billing_portal)
  end

  scope "/api", MoleculeWeb do
    pipe_through(:api)
    get("/:resourceType/:resourceId/comments", CommentController, :list)
    get("/:resourceType/:resourceId/comments/count", CommentController, :count)
    get("/comments/:id", CommentController, :show)
    get("/comments/:id/replies", CommentController, :replies)
    get("/:resourceType/:resourceId/reactions", ReactionController, :list)
    get("/tags", TagController, :list)
    get("/tags/popular", TagController, :popular)
    get("/tags/:slug/resources", TagController, :resources)
    get("/tags/:id", TagController, :read)
    get("/:resourceType/:resourceId/reviews", ReviewController, :list)
    get("/:resourceType/:resourceId/reviews/rating", ReviewController, :rating)
    get("/reviews/:id", ReviewController, :read)
    get("/:targetType/:targetId/followers", FollowController, :list)
  end

  scope "/" do
    pipe_through(:api)
    get("/health/live", MoleculeWeb.HealthController, :live)
    get("/health/ready", MoleculeWeb.HealthController, :ready)
    get("/health", MoleculeWeb.HealthController, :show)
  end
end

defmodule MoleculeWeb.HealthController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Lifecycle

  def live(conn, _) do
    r = Lifecycle.live()

    body = %{
      status: if(r.live, do: "live", else: "not_live"),
      uptimeMs: r.uptimeMs,
      checks: r.checks
    }

    probe(conn, r.live, body)
  end

  def ready(conn, _) do
    r = Lifecycle.ready()

    status =
      cond do
        r.ready -> "ready"
        r.draining -> "draining"
        true -> "not_ready"
      end

    body = Map.take(r, [:state, :warm, :inFlightRequests, :checks]) |> Map.put(:status, status)
    conn = if r.draining, do: put_resp_header(conn, "connection", "close"), else: conn
    probe(conn, r.ready, body)
  end

  defp probe(conn, ok, body),
    do:
      conn
      |> put_resp_header("cache-control", "no-store")
      |> put_status(if(ok, do: 200, else: 503))
      |> json(body)

  def show(conn, _), do: json(conn, %{status: "ok"})
end

defmodule MoleculeWeb.ErrorJSON do
  def render(template, _), do: %{error: Phoenix.Controller.status_message_from_template(template)}
end

defmodule MoleculeWeb.DrainHeader do
  @moduledoc "Standalone drain-header plug attaching `Connection: close` whenever the lifecycle provider is draining."
  @behaviour Plug
  alias Molecule.Lifecycle

  @impl true
  def init(opts), do: opts

  @impl true
  def call(conn, opts) do
    draining =
      case opts[:provider] do
        {mod, target} -> mod.run(target, :draining?, [])
        _ -> Lifecycle.has_provider?() and Lifecycle.draining?()
      end

    if draining, do: Plug.Conn.put_resp_header(conn, "connection", "close"), else: conn
  end
end

defmodule MoleculeWeb.TrackedRouter do
  @behaviour Plug
  alias Molecule.Lifecycle
  @impl true
  def init(opts), do: MoleculeWeb.Router.init(opts)
  @impl true
  def call(%{request_path: path} = conn, opts) when path in ["/health/live", "/health/ready"],
    do: MoleculeWeb.Router.call(conn, opts)

  def call(conn, opts) do
    release = Lifecycle.begin_request()

    try do
      conn =
        if Lifecycle.draining?(),
          do: Plug.Conn.put_resp_header(conn, "connection", "close"),
          else: conn

      MoleculeWeb.Router.call(conn, opts)
    after
      release.()
    end
  end
end

defmodule MoleculeWeb.Endpoint do
  use Phoenix.Endpoint, otp_app: :molecule_web
  plug(Plug.RequestId)
  import MoleculeWeb.Security, only: [origin: 2, parse: 2]
  plug(:origin)
  plug(:parse)
  plug(MoleculeWeb.TrackedRouter)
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
