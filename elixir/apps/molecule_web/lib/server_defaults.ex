defmodule MoleculeWeb.ServerDefaults do
  @moduledoc """
  Native Elixir/Phoenix equivalents of the framework default bond, server, and
  middleware adapter packages:
  - `@molecule/api-bonds-default-express` / `@molecule/api-server-default-express`
  - `@molecule/api-bonds-default-hono` / `@molecule/api-server-default-hono`
  - `@molecule/api-bonds-default-fastify` / `@molecule/api-server-default-fastify`
  - `@molecule/api-bonds-default-nestjs` / `@molecule/api-server-default-nestjs`
  - `@molecule/api-middleware-{body-parser,cookie-parser,cors}-{fastify,nestjs}`
  """
  import Plug.Conn
  alias MoleculeWeb.{CookieParser, Cors, Hono}

  @frameworks ~w(express hono fastify nestjs)

  def frameworks, do: @frameworks

  # ── Fastify / NestJS middleware adapter factories ────────────────────────

  def cors_factory(framework, opts \\ %{}) when framework in @frameworks do
    if opts["credentials"] == true and Map.get(opts, "origin", true) in [true, "*"] do
      raise ArgumentError, "Credentialed CORS requires an explicit origin allowlist."
    end

    Cors.factory(opts)
  end

  def cookie_parser_factory(framework, secret \\ nil, opts \\ []) when framework in @frameworks do
    if secret == [] or Enum.any?(List.wrap(secret), &(&1 in [nil, ""])) do
      raise ArgumentError, "Cookie signing secrets must be nonempty."
    end

    CookieParser.Signed.factory(secret, Keyword.put(opts, :quoted, framework != "express"))
  end

  def body_parser_factory(framework, opts \\ nil) when framework in @frameworks do
    Hono.body(opts)
  end

  # ── Default bonds wiring & server pipeline builder ───────────────────────

  def setup_default_bonds(framework, opts \\ %{}) when framework in @frameworks do
    env = opts["env"] || opts[:env] || %{}
    production? = opts["production"] == true or env["NODE_ENV"] == "production"
    app_origin = env["APP_ORIGIN"]
    session_secret = env["SESSION_SECRET"]

    cors_opts =
      if is_binary(app_origin) and app_origin != "" do
        %{"origin" => app_origin, "credentials" => true}
      else
        if production?, do: %{"origin" => false}, else: %{"origin" => "*"}
      end

    %{
      "framework" => framework,
      "production" => production?,
      "cors" => cors_opts,
      "bodyParser" => %{"limit" => opts["bodyLimit"] || "2mb"},
      "cookieParser" => %{"signed" => is_binary(session_secret) and session_secret != ""},
      "healthPath" => "/health",
      "readinessPath" => "/health/ready"
    }
  end

  def create_server(framework, opts \\ %{}) when framework in @frameworks do
    bonds = setup_default_bonds(framework, opts)
    cors_mw = cors_factory(framework, bonds["cors"])
    body_mw = body_parser_factory(framework, opts["bodyOptions"])

    handler = fn conn ->
      conn = conn |> cors_mw.()

      if conn.halted do
        conn
      else
        case {conn.method, conn.request_path} do
          {"GET", "/health"} ->
            conn
            |> put_resp_content_type("application/json")
            |> send_resp(200, Jason.encode!(%{"status" => "ok", "framework" => framework}))

          {"GET", "/health/ready"} ->
            conn
            |> put_resp_content_type("application/json")
            |> send_resp(200, Jason.encode!(%{"status" => "ready", "framework" => framework}))

          _ ->
            conn = body_mw.(conn)

            if conn.halted do
              conn
            else
              case opts["mount"] do
                fun when is_function(fun, 1) ->
                  fun.(conn)

                _ ->
                  conn
                  |> put_resp_content_type("application/json")
                  |> send_resp(404, Jason.encode!(%{"error" => "Not found"}))
              end
            end
        end
      end
    end

    %{"framework" => framework, "bonds" => bonds, "call" => handler}
  end

  def require_auth(conn) do
    case conn.assigns[:session] do
      %{"userId" => uid} when is_binary(uid) and uid != "" ->
        conn

      _ ->
        conn
        |> put_resp_content_type("application/json")
        |> send_resp(
          401,
          Jason.encode!(%{"error" => "Unauthorized", "errorKey" => "resource.error.unauthorized"})
        )
        |> halt()
    end
  end

  def validation_error(conn, message, error_key \\ "resource.error.validationFailed") do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(400, Jason.encode!(%{"error" => message, "errorKey" => error_key}))
    |> halt()
  end
end
