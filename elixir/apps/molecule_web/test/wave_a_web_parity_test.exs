defmodule MoleculeWeb.WaveAWebParityTest do
  use ExUnit.Case
  import Plug.Conn
  import Plug.Test
  alias Molecule.{Accounts, Bond, Lifecycle}
  alias MoleculeWeb.{DrainHeader, Endpoint, RequestBody, Upload}

  defp req(method, path, body, token \\ nil, extra_headers \\ []) do
    conn =
      conn(method, path, if(is_binary(body), do: body, else: Jason.encode!(body)))
      |> put_req_header("content-type", "application/json")

    conn = Enum.reduce(extra_headers, conn, fn {k, v}, c -> put_req_header(c, k, v) end)
    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    Endpoint.call(conn, [])
  end

  test "RequestBody handles >1MB chunked JSON, gzip inflation, verify/reviver and Upload errorKey forwarding" do
    # 1.2 MB JSON body (previously falsely 413'd because single Plug.Conn.read_body stops at 1MB)
    big_val = String.duplicate("a", 1_200_000)
    big_json = Jason.encode!(%{"blob" => big_val})

    big_conn =
      conn("POST", "/test", big_json)
      |> put_req_header("content-type", "application/json")
      |> RequestBody.parse()

    refute big_conn.halted
    assert byte_size(big_conn.body_params["blob"]) == 1_200_000

    # Gzip inflation
    gz = :zlib.gzip(~s({"ok":true}))

    gz_conn =
      conn("POST", "/test", gz)
      |> put_req_header("content-type", "application/json")
      |> put_req_header("content-encoding", "gzip")
      |> RequestBody.parse()

    refute gz_conn.halted
    assert gz_conn.body_params == %{"ok" => true}

    # Unsupported content-encoding -> 415
    bad_enc =
      conn("POST", "/test", "abc")
      |> put_req_header("content-type", "application/json")
      |> put_req_header("content-encoding", "zstd")
      |> RequestBody.parse()

    assert bad_enc.halted
    assert bad_enc.status == 415
    assert Jason.decode!(bad_enc.resp_body)["errorKey"] == "middleware.error.encoding.unsupported"

    # Verify & reviver callbacks + gb unit parsing
    assert RequestBody.bytes("1gb") == 1_073_741_824

    parser =
      RequestBody.factory(%{
        "verify" => fn _c, raw -> send(self(), {:verified, raw}) end,
        "reviver" => fn m -> Map.put(m, "revived", true) end
      })

    vr =
      conn("POST", "/test", ~s({"x":1}))
      |> put_req_header("content-type", "application/json")
      |> parser.()

    assert_received {:verified, ~s({"x":1})}
    assert vr.body_params == %{"x" => 1, "revived" => true}

    # Upload forwards arbitrary 4xx refusal errorKey and survives discard failure
    defmodule RefusingStorage do
      @behaviour Upload
      @impl true
      def store(_, _, _, _), do: {:error, {422, "custom.error.virusDetected", "Infected file"}}
      @impl true
      def delete(_, _), do: raise("cleanup failed")
    end

    up =
      Upload.factory(%{
        "field" => "file",
        "maxFiles" => 1,
        "storage" => fn -> {RefusingStorage, nil} end
      })

    boundary = "----moltest"

    mp =
      "--#{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--#{boundary}--\r\n"

    res =
      conn("POST", "/upload", mp)
      |> put_req_header("content-type", "multipart/form-data; boundary=#{boundary}")
      |> RequestBody.parse()
      |> up.()

    assert res.halted
    assert res.status == 422
    assert Jason.decode!(res.resp_body)["errorKey"] == "custom.error.virusDetected"
  end

  test "DrainHeader sets Connection: close when draining" do
    server = start_supervised!({Lifecycle.OTP, []}, id: :drain_hdr_srv)
    c1 = conn("GET", "/ping") |> DrainHeader.call(provider: {Lifecycle.OTP, server})
    assert get_resp_header(c1, "connection") == []
    Lifecycle.OTP.start_draining(server, "deploy")
    c2 = conn("GET", "/ping") |> DrainHeader.call(provider: {Lifecycle.OTP, server})
    assert get_resp_header(c2, "connection") == ["close"]
  end

  test "User resource supports /me rewrite, username login, full profile updates, OAuth-only password set, OAuth redirect decode and payment routes" do
    uname = "user_" <> String.slice(Ecto.UUID.generate(), 0, 8)
    email = uname <> "@example.test"
    pw = "SuperSecret123!"

    # Signup with username + email
    reg = req(:post, "/api/users", %{email: email, username: uname, name: "Ada", password: pw})
    assert reg.status == 201
    token = reg.resp_cookies["token"].value
    assert ["Bearer " <> ^token] = get_resp_header(reg, "authorization")

    # Login by username works
    login_u = req(:post, "/api/users/log-in", %{username: uname, password: pw})
    assert login_u.status == 200

    # PATCH /api/users/me rewrites "me" -> user.id and updates bio + avatar + email (with currentPassword)
    new_email = "new_" <> email
    no_pw = req(:patch, "/api/users/me", %{email: new_email}, token)
    assert no_pw.status == 400
    assert Jason.decode!(no_pw.resp_body)["errorKey"] == "user.error.currentPasswordRequired"

    upd =
      req(
        :patch,
        "/api/users/me",
        %{
          bio: "Builder",
          avatar: "data:image/png;base64,AA==",
          email: new_email,
          currentPassword: pw
        },
        token
      )

    assert upd.status == 200
    props = Jason.decode!(upd.resp_body)["props"]
    assert props["bio"] == "Builder"
    assert props["avatar"] == "data:image/png;base64,AA=="
    assert props["email"] == new_email

    # POST /api/users/me/password alias works
    pw2 = "NewSecret456!"
    ch = req(:post, "/api/users/me/password", %{currentPassword: pw, newPassword: pw2}, token)
    assert ch.status == 200

    # Programmatic provision_user (idempotent) + get_public_profiles
    prov_email = "prov_" <> Ecto.UUID.generate() <> "@example.test"

    assert {:ok, %{user: p1, created: true}} =
             Accounts.provision_user(%{props: %{"email" => prov_email, "name" => "Bot"}})

    assert {:ok, %{user: p2, created: false}} =
             Accounts.provision_user(%{props: %{"email" => prov_email}})

    assert p1.id == p2.id
    profiles = Accounts.get_public_profiles([p1.id, props["id"]])
    assert Map.has_key?(profiles, p1.id) and Map.has_key?(profiles, props["id"])

    # Payment routes: plan downgrade, verify-payment replay guard, billing-portal, payment-notification
    records = start_supervised!({Agent, fn -> %{} end}, id: :pay_records)

    defmodule StubPay do
      def verify_subscription(_, "sub_1"),
        do:
          {:ok,
           %{
             "transactionId" => "tx_1",
             "productId" => "pro_mo",
             "expiresAt" => "2099-01-01T00:00:00Z"
           }}

      def create_portal_session(_, %{returnUrl: url}),
        do: {:ok, %{id: "bps_1", url: "https://portal.test?r=" <> url}}

      def notification_flow, do: :s2s
      def parse_notification(_, body), do: {:ok, body}
    end

    Bond.bond("plans", %{
      "" => %{planKey: "", price: 0},
      "pro_mo" => %{
        planKey: "pro_mo",
        price: 1000,
        platformKey: "stubpay",
        platformProductId: "pro_mo"
      }
    })

    Bond.bond("payment-records", %{
      store: fn rec ->
        Agent.get_and_update(records, fn m ->
          k = {rec.platformKey, rec.transactionId}
          if Map.has_key?(m, k), do: {{:error, :conflict}, m}, else: {:ok, Map.put(m, k, rec)}
        end)
      end,
      find_by_transaction: fn pk, tx -> Agent.get(records, &Map.get(&1, {pk, tx})) end
    })

    Bond.bond("payments", "stubpay", {StubPay, []})

    on_exit(fn ->
      Bond.unbond("plans")
      Bond.unbond("payment-records")
      Bond.unbond("payments", "stubpay")
      System.delete_env("PAYMENT_NOTIFICATION_SECRET")
    end)

    # Verify payment claims transaction & applies plan
    vp = req(:post, "/api/users/me/verify-payment/stubpay", %{subscriptionId: "sub_1"}, token)
    assert vp.status == 200
    assert Jason.decode!(vp.resp_body)["props"]["planKey"] == "pro_mo"

    # Another user trying to replay tx_1 gets 403 transactionAlreadyClaimed
    u2 = req(:post, "/api/users", %{email: "u2_" <> email, password: pw})
    t2 = u2.resp_cookies["token"].value
    replay = req(:post, "/api/users/me/verify-payment/stubpay", %{subscriptionId: "sub_1"}, t2)
    assert replay.status == 403
    assert Jason.decode!(replay.resp_body)["errorKey"] == "user.error.transactionAlreadyClaimed"

    # Billing portal
    bp = req(:post, "/api/users/me/billing-portal/stubpay", %{returnPath: "/settings"}, token)
    assert bp.status == 200
    assert Jason.decode!(bp.resp_body)["id"] == "bps_1"

    # Free plan downgrade preserves unexpired paid planKey with planAutoRenews: false
    dg = req(:patch, "/api/users/me/plan", %{planKey: ""}, token)
    assert dg.status == 200
    dg_props = Jason.decode!(dg.resp_body)["props"]
    assert dg_props["planKey"] == "pro_mo"
    assert dg_props["planAutoRenews"] == false

    # S2S payment notification requires secret (503 unset, 403 wrong, 200 right)
    assert req(:post, "/api/users/payment-notification/stubpay", %{type: "cancel"}).status == 503
    System.put_env("PAYMENT_NOTIFICATION_SECRET", "top-secret-123")

    assert req(:post, "/api/users/payment-notification/stubpay", %{type: "cancel"}, nil, [
             {"x-payment-notification-secret", "wrong"}
           ]).status == 403

    assert req(
             :post,
             "/api/users/payment-notification/stubpay",
             %{type: "cancel", transactionId: "tx_1"},
             nil,
             [{"x-payment-notification-secret", "top-secret-123"}]
           ).status == 200
  end

  test "cookie-only session renewal renews HttpOnly cookies without emitting Authorization header" do
    prev = System.get_env("JWT_REFRESH_TIME")
    System.put_env("JWT_REFRESH_TIME", "1")

    on_exit(fn ->
      if prev,
        do: System.put_env("JWT_REFRESH_TIME", prev),
        else: System.delete_env("JWT_REFRESH_TIME")
    end)

    email = "renew_" <> Ecto.UUID.generate() <> "@example.test"
    pw = "SuperSecret123!"
    reg = req(:post, "/api/users", %{email: email, name: "Ada", password: pw})
    assert reg.status == 201
    token = reg.resp_cookies["token"].value
    assert ["Bearer " <> ^token] = get_resp_header(reg, "authorization")

    Process.sleep(1100)
    refreshed = req(:get, "/api/users/me", %{}, token)
    assert refreshed.status == 200
    assert get_resp_header(refreshed, "authorization") == []
    refute Map.has_key?(Jason.decode!(refreshed.resp_body), "accessToken")
    assert %{http_only: true, value: next_token} = refreshed.resp_cookies["token"]
    assert next_token != token
  end
end
