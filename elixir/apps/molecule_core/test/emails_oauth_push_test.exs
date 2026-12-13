defmodule Molecule.EmailsOAuthPushTest do
  use ExUnit.Case, async: true

  alias Molecule.EmailsInbound.{AgentMail, Mailgun, SES}
  alias Molecule.Email.SES, as: EmailSES
  alias Molecule.OAuth.{Apple, Microsoft}
  alias Molecule.OAuthClient.Generic, as: OAuthClient
  alias Molecule.Push.{FCM, WebPush}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/wave_c_part1.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  test "published AgentMail inbound webhook signature, parsing and reply parity", %{ref: ref} do
    am = ref["agentmail"]
    now_sec = ref["nowSec"]
    opts = [webhook_secret: am["svixSecret"], api_key: "am_test_key", now_seconds: now_sec]

    assert AgentMail.verify_signature(
             opts,
             %{
               "svix-id" => "msg_1",
               "svix-timestamp" => Integer.to_string(now_sec),
               "svix-signature" => "v1,#{am["svixSig"]}"
             },
             am["amBody"]
           )

    refute AgentMail.verify_signature(
             opts,
             %{
               "svix-id" => "msg_1",
               "svix-timestamp" => Integer.to_string(now_sec),
               "svix-signature" => "v1,AAAA"
             },
             am["amBody"]
           )

    AgentMail.reset_inbox_memo()
    parsed = AgentMail.parse_webhook_payload(opts, %{}, am["amBody"])
    assert parsed == am["parsed"]

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      assert conn.method == "POST"
      assert Jason.decode!(raw) == Jason.decode!(am["replyReq"]["body"])

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(%{"message_id" => "<reply-1@agentmail.to>"}))
    end

    assert AgentMail.reply_to(opts ++ [plug: plug], parsed, %{"textBody" => "Thanks!"}) ==
             am["reply"]
  end

  test "published Mailgun inbound HMAC verification and form parsing parity", %{ref: ref} do
    mg = ref["mailgun"]
    opts = [webhook_signing_key: mg["mgKey"], now_seconds: ref["nowSec"]]

    assert Mailgun.verify_signature(opts, %{}, mg["mgForm"]) == mg["verified"]
    refute Mailgun.verify_signature(opts, %{}, "timestamp=1&token=x&signature=00")

    parsed = Mailgun.parse_webhook_payload(opts, %{}, mg["mgForm"])
    assert parsed == mg["parsed"]
  end

  test "published SES inbound SNS canonical string, cert URL guard and notification parsing", %{
    ref: ref
  } do
    ses = ref["sesInbound"]
    assert SES.build_sns_canonical_string(ses["snsNotification"]) == ses["canonical"]

    assert [
             SES.allowed_signing_cert_url?("https://sns.us-east-1.amazonaws.com/cert.pem"),
             SES.allowed_signing_cert_url?("https://evil.example.com/cert.pem")
           ] == ses["certAllowed"]

    assert SES.parse_webhook_payload([], %{}, Jason.encode!(ses["snsNotification"])) ==
             ses["parsed"]

    sub_conf =
      SES.parse_webhook_payload(
        [],
        %{},
        Jason.encode!(%{
          "Type" => "SubscriptionConfirmation",
          "MessageId" => "sub-1",
          "TopicArn" => ses["snsNotification"]["TopicArn"],
          "Message" => "confirm",
          "SubscribeURL" => "https://sns.us-east-1.amazonaws.com/confirm",
          "Token" => "tok",
          "Timestamp" => "2026-05-01T12:00:00.000Z"
        })
      )

    assert sub_conf == ses["subConf"]

    # Fail-closed when neither topic_arn nor account_id is configured
    assert_raise Molecule.EmailsInbound.Helpers.Error, ~r/fail-closed/, fn ->
      SES.verify_signature([], %{}, "{}")
    end
  end

  test "published SES outbound SigV4 MIME delivery and error normalization", %{ref: ref} do
    assert ref["sesOutInfo"]["hasSendMail"]

    # Missing credentials returns 503 config.notConfigured
    assert {:error, %{status_code: 503, error_key: "config.notConfigured"}} =
             EmailSES.send_mail([], %{
               from: "a@b.test",
               to: "c@d.test",
               subject: "Hi",
               text: "Body"
             })

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      assert conn.request_path == "/v2/email/outbound-emails"

      assert Plug.Conn.get_req_header(conn, "authorization")
             |> hd()
             |> String.starts_with?("AWS4-HMAC-SHA256 ")

      payload = Jason.decode!(raw)
      decoded_mime = payload["Content"]["Raw"]["Data"] |> Base.decode64!()
      assert decoded_mime =~ "Subject: Hello SES"
      assert decoded_mime =~ "Hello body"

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(%{"MessageId" => "ses-msg-123"}))
    end

    assert {:ok,
            %{
              accepted: ["to@example.test"],
              rejected: [],
              messageId: "ses-msg-123",
              response: "ses-msg-123"
            }} =
             EmailSES.send_mail(
               [
                 access_key_id: "AKIA_TEST",
                 secret_access_key: "SECRET_TEST",
                 region: "us-east-1",
                 plug: plug
               ],
               %{
                 from: "from@example.test",
                 to: "to@example.test",
                 subject: "Hello SES",
                 text: "Hello body"
               }
             )
  end

  test "published Apple OAuth authorize URL, ES256 client secret, JWKS RS256 ID-token verify", %{
    ref: ref
  } do
    a = ref["oauthApple"]

    opts = [
      client_id: "com.example.web",
      team_id: "TEAM123456",
      key_id: "KEY1234567",
      private_key: a["ecPrivPem"],
      app_origin: "https://app.example.test",
      now_seconds: ref["nowSec"]
    ]

    assert Apple.get_authorization_url(opts, %{
             state: "st-1",
             redirectUri: "https://app.example.test/cb",
             nonce: "n-1"
           })
           |> URI.parse()
           |> Map.update!(:query, &URI.decode_query/1) ==
             a["authzUrl"] |> URI.parse() |> Map.update!(:query, &URI.decode_query/1)

    assert Apple.get_authorize_url(opts, %{
             state: "st-2",
             redirectUri: "https://app.example.test/cb",
             codeChallenge: "ignored-pkce"
           })
           |> URI.parse()
           |> Map.update!(:query, &URI.decode_query/1) ==
             a["authorizeUrl"] |> URI.parse() |> Map.update!(:query, &URI.decode_query/1)

    jwt =
      Apple.create_apple_client_secret(%{
        teamId: "TEAM123456",
        clientId: "com.example.web",
        keyId: "KEY1234567",
        privateKey: a["ecPrivPem"],
        lifetimeSeconds: 600,
        nowSeconds: ref["nowSec"]
      })

    assert length(String.split(jwt, ".")) == a["clientSecretParts"]

    Apple.reset_jwks_cache()

    plug = fn conn ->
      body =
        if String.contains?(conn.request_path, "/auth/token"),
          do: %{"access_token" => "at-apple", "id_token" => a["appleIdToken"]},
          else: %{"keys" => [a["rsaJwk"]]}

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(body))
    end

    verified = Apple.verify(opts ++ [plug: plug], "code-1", nil, "https://app.example.test/cb")
    assert Map.new(verified, fn {k, v} -> {to_string(k), v} end) == a["verify"]
  end

  test "published Microsoft OAuth authorize URL, tenant-pinned RS256 verify and Graph profile", %{
    ref: ref
  } do
    ms = ref["oauthMicrosoft"]
    a = ref["oauthApple"]

    opts = [
      client_id: "ms-client",
      client_secret: "ms-secret",
      tenant_id: "common",
      now_seconds: ref["nowSec"]
    ]

    assert Microsoft.get_authorize_url(opts, %{
             state: "ms-st",
             redirectUri: "https://app.example.test/ms/cb",
             codeChallenge: "ch-1"
           })
           |> URI.parse()
           |> Map.update!(:query, &URI.decode_query/1) ==
             ms["authorizeUrl"] |> URI.parse() |> Map.update!(:query, &URI.decode_query/1)

    Microsoft.clear_jwks_cache()

    jwks_plug = fn conn ->
      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(%{"keys" => [a["rsaJwk"]]}))
    end

    assert Microsoft.verify_microsoft_id_token(opts ++ [plug: jwks_plug], ms["msIdToken"], %{
             tenantId: "common",
             audience: "ms-client"
           }) == ms["idClaims"]

    verify_plug = fn conn ->
      body =
        if String.contains?(conn.request_path, "/oauth2/v2.0/token") do
          %{"access_token" => "ms-at-1"}
        else
          %{
            "id" => "ms-u-1",
            "displayName" => "Grace Hopper",
            "mail" => "grace@contoso.test",
            "userPrincipalName" => "grace@contoso.onmicrosoft.com"
          }
        end

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(body))
    end

    verified =
      Microsoft.verify(
        opts ++ [plug: verify_plug],
        "ms-code",
        "ver-1",
        "https://app.example.test/ms/cb"
      )

    assert Map.new(verified, fn {k, v} -> {to_string(k), v} end) == ms["verify"]
  end

  test "published generic OAuth client auth URL, Basic header token exchange and resource calls",
       %{ref: ref} do
    oc = ref["oauthClient"]

    cfg = %{
      clientId: "cid-1",
      clientSecret: "csec-1",
      authorizationUrl: "https://idp.example.test/authorize",
      tokenUrl: "https://idp.example.test/token",
      revocationUrl: "https://idp.example.test/revoke",
      redirectUri: "https://app.example.test/cb",
      scopes: ["read", "write"]
    }

    assert OAuthClient.get_authorization_url([], cfg, %{state: "s1", codeChallenge: "cc1"})
           |> URI.parse()
           |> Map.update!(:query, &URI.decode_query/1) ==
             oc["authUrl"] |> URI.parse() |> Map.update!(:query, &URI.decode_query/1)

    plug = fn conn ->
      assert Plug.Conn.get_req_header(conn, "authorization") == [oc["reqAuthHeader"]]

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(
        200,
        Jason.encode!(%{
          "access_token" => "tok-1",
          "token_type" => "Bearer",
          "refresh_token" => "ref-1",
          "expires_in" => 3600,
          "scope" => "read write"
        })
      )
    end

    tok =
      OAuthClient.get_token([client_auth_method: "header", plug: plug], cfg, "auth-code", %{
        codeVerifier: "cv1"
      })

    assert Map.delete(tok, "expiresAt") == oc["token"]
  end

  test "published FCM message builder, RS256 token exchange and 410 UNREGISTERED normalization",
       %{ref: ref} do
    f = ref["fcm"]
    now_sec = ref["nowSec"]

    msg =
      FCM.build_fcm_message(
        "dev-tok-1",
        %{
          title: "Alert",
          options: %{
            body: "Server up",
            image: "https://cdn.test/i.png",
            data: %{count: 3, ok: true},
            tag: "t1",
            badge: "7"
          }
        },
        %{ttl: 120, urgency: "high", topic: "ops"},
        now_sec
      )

    # Compare structure ignoring 1-2s wall-clock drift on apns-expiration
    assert put_in(msg, ["message", "apns", "headers", "apns-expiration"], "EXP") ==
             put_in(f["msg"], ["message", "apns", "headers", "apns-expiration"], "EXP")

    silent =
      FCM.build_fcm_message(
        "dev-tok-2",
        %{title: "Hidden", options: %{silent: true, data: %{sync: "1"}}},
        %{ttl: 60},
        now_sec
      )

    assert put_in(silent, ["message", "apns", "headers", "apns-expiration"], "EXP") ==
             put_in(f["silent"], ["message", "apns", "headers", "apns-expiration"], "EXP")

    # Verify UNREGISTERED normalizes to status_code 410
    priv = :public_key.generate_key({:rsa, 2048, 65537})
    rsa_pem = :public_key.pem_encode([:public_key.pem_entry_encode(:RSAPrivateKey, priv)])
    FCM.clear_token_cache()

    plug = fn conn ->
      if String.contains?(conn.request_path, "/token") do
        conn
        |> Plug.Conn.put_resp_content_type("application/json")
        |> Plug.Conn.send_resp(
          200,
          Jason.encode!(%{"access_token" => "fcm-at", "expires_in" => 3600})
        )
      else
        conn
        |> Plug.Conn.put_resp_content_type("application/json")
        |> Plug.Conn.send_resp(
          404,
          Jason.encode!(%{
            "error" => %{
              "status" => "NOT_FOUND",
              "message" => "Requested entity was not found.",
              "details" => [%{"errorCode" => "UNREGISTERED"}]
            }
          })
        )
      end
    end

    err =
      assert_raise FCM.FcmPushError, fn ->
        FCM.send(
          [
            project_id: "proj-1",
            client_email: "svc@proj-1.iam.gserviceaccount.com",
            private_key: rsa_pem,
            plug: plug
          ],
          "dead-token",
          %{title: "Hi"}
        )
      end

    assert err.status_code == 410
    assert err.message =~ "UNREGISTERED"
  end

  test "published Web Push VAPID keygen, ES256 auth header and RFC 8291 aes128gcm send", %{
    ref: ref
  } do
    wp = ref["webPush"]
    keys = WebPush.generate_vapid_keys()
    assert String.length(keys["publicKey"]) == wp["keysLen"]["pub"]
    assert String.length(keys["privateKey"]) == wp["keysLen"]["priv"]

    inst_opts = [instance_key: :wp_test_1]
    WebPush.reset_config(:wp_test_1)

    assert :ok =
             WebPush.configure(inst_opts, %{
               email: "ops@example.test",
               publicKey: keys["publicKey"],
               privateKey: keys["privateKey"]
             })

    assert WebPush.get_public_key(inst_opts) == keys["publicKey"]

    {ua_pub, _} = :crypto.generate_key(:ecdh, :prime256v1)
    auth_secret = :crypto.strong_rand_bytes(16)

    {:ok, listen} =
      :gen_tcp.listen(0, [:binary, active: false, reuseaddr: true, ip: {127, 0, 0, 1}])

    {:ok, port} = :inet.port(listen)
    parent = self()

    Task.start_link(fn ->
      {:ok, sock} = :gen_tcp.accept(listen, 5_000)
      {:ok, data} = :gen_tcp.recv(sock, 0, 5_000)
      send(parent, {:wire_request, data})

      :gen_tcp.send(
        sock,
        "HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
      )

      :gen_tcp.close(sock)
      :gen_tcp.close(listen)
    end)

    res =
      WebPush.send(
        inst_opts,
        %{
          endpoint: "http://127.0.0.1:#{port}/sub/1",
          keys: %{
            p256dh: Base.url_encode64(ua_pub, padding: false),
            auth: Base.url_encode64(auth_secret, padding: false)
          }
        },
        %{title: "Hello WebPush"},
        %{ttl: 300, urgency: "high", topic: "news"}
      )

    assert res["statusCode"] == 201
    assert_receive {:wire_request, raw_http}, 2_000
    [head, body] = String.split(raw_http, "\r\n\r\n", parts: 2)
    lower_head = String.downcase(head)
    assert lower_head =~ "content-encoding: aes128gcm"
    assert lower_head =~ "authorization: vapid t="
    assert lower_head =~ "ttl: 300"
    assert lower_head =~ "urgency: high"
    assert lower_head =~ "topic: news"
    assert byte_size(body) > 86
  end
end
