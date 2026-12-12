defmodule Molecule.ServicesTest do
  use ExUnit.Case
  alias Molecule.{Analytics, Bond, Email, Secrets}

  setup do
    on_exit(fn -> Enum.each(["analytics", "email", "secrets"], &Bond.unbond/1) end)

    %{
      message: %{
        from: "sender@example.test",
        to: "inbox@example.test",
        subject: Ecto.UUID.generate(),
        text: "Local delivery"
      }
    }
  end

  @tag :tmp_dir
  test "environment and Doppler resolve secrets without changing callers", %{tmp_dir: dir} do
    path = Path.join(dir, "fixture.env")
    File.write!(path, "# ignored\nLOCAL_VALUE=\"one\\ntwo\"\n")
    Bond.bond("secrets", {Secrets.Env, [path: path]})
    assert Secrets.get("LOCAL_VALUE") == "one\ntwo"
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/secrets.mjs", __DIR__), path])
    assert Secrets.get("LOCAL_VALUE") == Jason.decode!(json)

    Req.Test.stub(:doppler, fn conn ->
      assert conn.request_path == "/v3/configs/config/secrets/download"
      assert Plug.Conn.get_req_header(conn, "authorization") == ["Bearer fixture"]
      Req.Test.json(conn, %{"LOCAL_VALUE" => "remote"})
    end)

    Bond.bond("secrets", {Secrets.Doppler, [token: "fixture", plug: {Req.Test, :doppler}]})
    assert Secrets.get("LOCAL_VALUE") == "remote"
  end

  test "analytics sends event identity and properties to the selected transport" do
    for {provider, path} <- [{Analytics.Mixpanel, "/track"}, {Analytics.PostHog, "/capture/"}] do
      Req.Test.stub(:analytics, fn conn ->
        assert conn.request_path == path
        {:ok, body, conn} = Plug.Conn.read_body(conn)

        case Jason.decode!(body) do
          [
            %{
              "event" => "signup",
              "properties" => %{"distinct_id" => "user", "token" => "fixture", "plan" => "free"}
            }
          ] ->
            Req.Test.json(conn, 1)

          %{
            "event" => "signup",
            "api_key" => "fixture",
            "distinct_id" => "user",
            "properties" => %{"plan" => "free"}
          } ->
            Req.Test.json(conn, %{"status" => 1})
        end
      end)

      Bond.bond("analytics", {provider, [token: "fixture", plug: {Req.Test, :analytics}]})

      assert Analytics.track(%{name: "signup", userId: "user", properties: %{"plan" => "free"}}) ==
               :ok
    end
  end

  test "email provider swaps preserve message contents and reject injected headers", %{
    message: message
  } do
    for {provider, path} <- [
          {Email.Mailgun, "/v3/example.test/messages"},
          {Email.SendGrid, "/v3/mail/send"}
        ] do
      Req.Test.stub(:email, fn conn ->
        assert conn.request_path == path
        {:ok, body, conn} = Plug.Conn.read_body(conn)
        assert String.contains?(body, message.subject)
        Req.Test.json(conn, %{"id" => "sent"})
      end)

      Bond.bond(
        "email",
        {provider, [domain: "example.test", token: "fixture", plug: {Req.Test, :email}]}
      )

      assert {:ok, %{accepted: ["inbox@example.test"], rejected: []}} = Email.deliver(message)

      assert {:error, :invalid_header} =
               Email.deliver(%{message | subject: "bad\r\nX-Injected: yes"})
    end
  end

  @tag :live
  test "Mailpit receives SMTP delivery", %{message: message} do
    Bond.bond(
      "email",
      {Email.SMTP, [relay: ~c"127.0.0.1", port: 1025, tls: :never, no_mx_lookups: true]}
    )

    assert {:ok, %{accepted: ["inbox@example.test"]}} = Email.deliver(message)

    assert Enum.any?(1..20, fn _ ->
             Process.sleep(50)
             response = Req.get!("http://127.0.0.1:8025/api/v1/messages")
             Enum.any?(response.body["messages"], &(&1["Subject"] == message.subject))
           end)
  end
end
