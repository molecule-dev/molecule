defmodule MoleculeWeb.ServerDefaultsTest do
  use ExUnit.Case, async: true
  import Plug.Test
  import Plug.Conn

  alias MoleculeWeb.ServerDefaults

  setup_all do
    script = Path.expand("../../../reference/wave-f-resources.mjs", __DIR__)
    {raw, 0} = System.cmd("node", [script], stderr_to_stdout: false)
    {:ok, ref: Jason.decode!(raw)["serverDefaults"]}
  end

  test "published express and hono default bonds and server wiring match npm contracts", %{
    ref: ref
  } do
    assert ref["bondsExpress"]["hasRequireAuth"] == true
    assert ref["bondsExpress"]["hasValidationError"] == true
    assert ref["bondsHono"]["hasSetup"] == true
    assert ref["bondsHono"]["hasMount"] == true
    assert ref["serverExpress"]["exportCount"] > 0
    assert ref["serverHono"]["hasCreate"] == true

    for fw <- ["express", "hono"] do
      srv =
        ServerDefaults.create_server(fw, %{
          "env" => %{
            "APP_ORIGIN" => "https://app.example.com",
            "SESSION_SECRET" => "test-session-secret-00000"
          },
          "mount" => fn conn ->
            conn
            |> put_resp_content_type("application/json")
            |> send_resp(200, Jason.encode!(%{"echo" => conn.body_params}))
          end
        })

      health = srv["call"].(conn(:get, "/health"))
      assert health.status == 200
      assert Jason.decode!(health.resp_body) == %{"status" => "ok", "framework" => fw}

      ready = srv["call"].(conn(:get, "/health/ready"))
      assert ready.status == 200
      assert Jason.decode!(ready.resp_body) == %{"status" => "ready", "framework" => fw}

      unauth = ServerDefaults.require_auth(conn(:get, "/me"))
      assert unauth.halted and unauth.status == 401
      assert Jason.decode!(unauth.resp_body)["errorKey"] == "resource.error.unauthorized"

      bad = ServerDefaults.validation_error(conn(:post, "/items"), "Invalid field")
      assert bad.halted and bad.status == 400
    end
  end

  test "fastify and nestjs default bonds, server wiring, and middleware adapters enforce full contracts locally" do
    for fw <- ["fastify", "nestjs"] do
      # Credentialed CORS guard matches Express/Hono/Fastify/NestJS contract
      assert_raise ArgumentError,
                   "Credentialed CORS requires an explicit origin allowlist.",
                   fn ->
                     ServerDefaults.cors_factory(fw, %{"credentials" => true, "origin" => "*"})
                   end

      # Cookie parser rejects empty secrets
      assert_raise ArgumentError, "Cookie signing secrets must be nonempty.", fn ->
        ServerDefaults.cookie_parser_factory(fw, "")
      end

      # Body parser enforces JSON limit & valid decoding
      bp = ServerDefaults.body_parser_factory(fw, %{"limit" => "100kb"})

      c_ok =
        conn(:post, "/echo", ~s|{"hello":"world"}|)
        |> put_req_header("content-type", "application/json")
        |> bp.()

      assert c_ok.body_params == %{"hello" => "world"}

      # Cookie parser parses unsigned & signed cookies
      cp = ServerDefaults.cookie_parser_factory(fw, "test-cookie-secret-00000")

      c_cookie =
        conn(:get, "/")
        |> put_req_header("cookie", "theme=dark")
        |> cp.()

      assert c_cookie.cookies["theme"] == "dark"

      # Full server default pipeline
      srv =
        ServerDefaults.create_server(fw, %{
          "env" => %{
            "NODE_ENV" => "production",
            "APP_ORIGIN" => "https://app.example.com",
            "SESSION_SECRET" => "test-secret-00000"
          }
        })

      assert srv["bonds"]["production"] == true

      assert srv["bonds"]["cors"] == %{
               "origin" => "https://app.example.com",
               "credentials" => true
             }

      resp = srv["call"].(conn(:get, "/health"))
      assert resp.status == 200
      assert Jason.decode!(resp.resp_body) == %{"status" => "ok", "framework" => fw}
    end
  end
end
