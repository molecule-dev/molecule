defmodule Molecule.ChannelsTest do
  use ExUnit.Case, async: true
  alias Molecule.Channel.{Discord, Messenger, Slack, Telegram, WhatsApp}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/channels.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  test "published Discord channel sends, Ed25519 webhook verification and inbound parsing", %{
    ref: %{"discord" => ref}
  } do
    assert Discord.list_supported_features() == ref["features"]
    assert Discord.name() == "discord"

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      assert conn.method == ref["req"]["method"]
      assert Plug.Conn.request_url(conn) == ref["req"]["url"]

      assert Plug.Conn.get_req_header(conn, "authorization") == [
               ref["req"]["headers"]["authorization"]
             ]

      assert Jason.decode!(raw) == ref["req"]["body"]
      Req.Test.json(conn, %{"id" => "m1", "timestamp" => "2026-03-01T12:00:00.000Z"})
    end

    opts = [
      bot_token: "disc-tok",
      public_key: ref["pubHex"],
      api_base_url: "https://discord.test/v10",
      plug: plug
    ]

    res =
      Discord.send_message(opts, "chan-1", %{
        kind: "rich",
        text: "Hello",
        buttons: [%{label: "Yes", value: "yes"}],
        attachments: [%{url: "https://img.test/a.png", contentType: "image/png", caption: "pic"}],
        thread_id: "thr-1"
      })

    assert res == ref["send"]

    assert Discord.verify_webhook_signature(
             opts,
             %{"X-Signature-Ed25519" => ref["sig"], "X-Signature-Timestamp" => ref["ts"]},
             ref["raw"]
           ) == ref["verifyGood"]

    assert Discord.verify_webhook_signature(
             opts,
             %{
               "X-Signature-Ed25519" => String.duplicate("00", 64),
               "X-Signature-Timestamp" => ref["ts"]
             },
             ref["raw"]
           ) == ref["verifyBad"]

    inputs = [
      %{
        "type" => 2,
        "channel_id" => "c1",
        "member" => %{"user" => %{"id" => "u1"}},
        "data" => %{"name" => "ping"}
      },
      %{
        "type" => 3,
        "channel" => %{"id" => "c2"},
        "user" => %{"id" => "u2"},
        "data" => %{"custom_id" => "yes"}
      },
      %{
        "content" => "hi",
        "channel_id" => "c3",
        "author" => %{"id" => "u3"},
        "message" => %{
          "attachments" => [
            %{"filename" => "a.txt", "content_type" => "text/plain", "url" => "https://x/a"}
          ]
        }
      }
    ]

    for {p, expected} <- Enum.zip(inputs, ref["inbound"]) do
      assert Map.delete(Discord.parse_inbound(opts, p), "receivedAt") == expected
    end
  end

  test "published Messenger channel sends, HMAC verification and inbound parsing", %{
    ref: %{"messenger" => ref}
  } do
    assert Messenger.list_supported_features() == ref["features"]
    assert Messenger.name() == "messenger"

    msgs = [
      %{kind: "text", text: "Hi"},
      %{
        kind: "rich",
        text: "Pick",
        buttons: [%{label: "A", value: "a"}, %{label: "B", value: "b"}]
      },
      %{
        kind: "rich",
        text: "Many",
        buttons: [
          %{label: "1", value: "1"},
          %{label: "2", value: "2"},
          %{label: "3", value: "3"},
          %{label: "4", value: "4"}
        ]
      },
      %{kind: "media", attachments: [%{url: "https://cdn.test/v.mp4"}]}
    ]

    for {msg, expected} <- Enum.zip(msgs, ref["sends"]) do
      plug = fn conn ->
        {:ok, raw, conn} = Plug.Conn.read_body(conn)
        assert Plug.Conn.request_url(conn) == expected["req"]["url"]
        assert Jason.decode!(raw) == expected["req"]["body"]
        Req.Test.json(conn, %{"message_id" => "mid-1"})
      end

      opts = [
        page_access_token: "fb-tok",
        app_secret: "fb-secret",
        api_base_url: "https://fb.test",
        plug: plug
      ]

      res = Messenger.send_message(opts, "psid-1", msg)
      assert res["messageId"] == expected["messageId"]
    end

    opts = [app_secret: "fb-secret"]

    assert Messenger.verify_webhook_signature(
             opts,
             %{"X-Hub-Signature-256" => ref["sig"]},
             ref["body"]
           ) == ref["verifyGood"]

    assert Messenger.verify_webhook_signature(
             opts,
             %{"X-Hub-Signature-256" => "sha256=deadbeef"},
             ref["body"]
           ) == ref["verifyBad"]

    for expected <- ref["inbound"] do
      assert Messenger.parse_inbound(opts, expected["payload"]) == expected
    end
  end

  test "published Slack channel sends, signing verification and slash/event inbound parsing", %{
    ref: %{"slack" => ref}
  } do
    assert Slack.list_supported_features() == ref["features"]
    assert Slack.name() == "slack"

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      assert Plug.Conn.get_req_header(conn, "authorization") == ["Bearer slack-tok"]
      assert Jason.decode!(raw) == ref["payload"]
      Req.Test.json(conn, %{"ok" => true, "ts" => "1700000000.500"})
    end

    opts = [
      bot_token: "slack-tok",
      signing_secret: "slack-sec",
      api_base_url: "https://slack.test/api",
      plug: plug
    ]

    res =
      Slack.send_message(opts, "C1", %{
        kind: "rich",
        text: "Deploy?",
        thread_id: "1699999999.001",
        buttons: [%{label: "Go", value: "go"}],
        attachments: [
          %{filename: "img", url: "https://x/i.png", contentType: "image/png", caption: "cap1"},
          %{
            filename: "doc",
            url: "https://x/d.pdf",
            contentType: "application/pdf",
            caption: "cap2"
          }
        ]
      })

    assert res == ref["res"]

    assert Slack.verify_webhook_signature(
             opts,
             %{"x-slack-signature" => ref["sig"], "x-slack-request-timestamp" => ref["ts"]},
             ref["body"]
           ) == ref["verifyGood"]

    assert Slack.verify_webhook_signature(
             opts,
             %{"x-slack-signature" => "v0=bad", "x-slack-request-timestamp" => ref["ts"]},
             ref["body"]
           ) == ref["verifyBad"]

    [slash_exp, event_exp] = ref["inbound"]
    assert Map.delete(Slack.parse_inbound(opts, ref["body"]), "receivedAt") == slash_exp
    assert Slack.parse_inbound(opts, event_exp["payload"]) == event_exp
  end

  test "published Telegram channel sends, secret header verification and update parsing", %{
    ref: %{"telegram" => ref}
  } do
    assert Telegram.list_supported_features() == ref["features"]
    assert Telegram.name() == "telegram"

    msgs = [
      %{kind: "text", text: "<b>Hi</b>", thread_id: "42", buttons: [%{label: "OK", value: "ok"}]},
      %{
        kind: "media",
        text: "cap",
        attachments: [%{url: "https://x/a.jpg", filename: "a.jpg", contentType: "image/jpeg"}]
      },
      %{
        kind: "media",
        attachments: [%{url: "https://x/a.pdf", filename: "a.pdf", caption: "pdf"}]
      }
    ]

    for {msg, expected} <- Enum.zip(msgs, ref["sends"]) do
      plug = fn conn ->
        {:ok, raw, conn} = Plug.Conn.read_body(conn)
        assert Plug.Conn.request_url(conn) == expected["req"]["url"]
        assert Jason.decode!(raw) == expected["req"]["body"]

        Req.Test.json(conn, %{
          "ok" => true,
          "result" => %{"message_id" => 99, "date" => 1_700_000_000}
        })
      end

      opts = [
        bot_token: "tg-tok",
        webhook_secret: "tg-sec",
        api_base_url: "https://tg.test",
        plug: plug
      ]

      assert Telegram.send_message(opts, "12345", msg) == expected["res"]
    end

    opts = [webhook_secret: "tg-sec"]

    assert Telegram.verify_webhook_signature(
             opts,
             %{"X-Telegram-Bot-Api-Secret-Token" => "tg-sec"},
             ""
           ) == ref["verifyGood"]

    assert Telegram.verify_webhook_signature(
             opts,
             %{"X-Telegram-Bot-Api-Secret-Token" => "wrong"},
             ""
           ) == ref["verifyBad"]

    for expected <- ref["inbound"] do
      actual = Telegram.parse_inbound(opts, expected["payload"])

      actual =
        if Map.has_key?(expected, "receivedAt"),
          do: actual,
          else: Map.delete(actual, "receivedAt")

      assert actual == expected
    end
  end

  test "published WhatsApp channel sends, HMAC verification and Cloud API webhook parsing", %{
    ref: %{"whatsapp" => ref}
  } do
    assert WhatsApp.list_supported_features() == ref["features"]
    assert WhatsApp.name() == "whatsapp"

    msgs = [
      %{kind: "text", text: "Hello WA"},
      %{
        kind: "rich",
        text: "Choose",
        buttons: [
          %{label: "1", value: "v1"},
          %{label: "2", value: "v2"},
          %{label: "3", value: "v3"},
          %{label: "4", value: "v4"}
        ]
      },
      %{
        kind: "media",
        text: "doc cap",
        attachments: [
          %{url: "https://x/f.pdf", filename: "f.pdf", contentType: "application/pdf"}
        ]
      },
      %{
        kind: "text",
        payload: %{template: %{name: "hello_world", language: "en_US", bodyParameters: ["Ada"]}}
      }
    ]

    for {msg, expected} <- Enum.zip(msgs, ref["sends"]) do
      plug = fn conn ->
        {:ok, raw, conn} = Plug.Conn.read_body(conn)
        assert Plug.Conn.request_url(conn) == expected["req"]["url"]

        assert Plug.Conn.get_req_header(conn, "authorization") == [
                 expected["req"]["headers"]["authorization"]
               ]

        assert Jason.decode!(raw) == expected["req"]["body"]
        Req.Test.json(conn, %{"messages" => [%{"id" => "wamid.1"}]})
      end

      opts = [
        access_token: "wa-tok",
        phone_number_id: "PN1",
        app_secret: "wa-sec",
        api_base_url: "https://wa.test",
        plug: plug
      ]

      res = WhatsApp.send_message(opts, "15551234567", msg)
      assert res["messageId"] == expected["messageId"]
    end

    opts = [app_secret: "wa-sec"]

    assert WhatsApp.verify_webhook_signature(
             opts,
             %{"x-hub-signature-256" => ref["sig"]},
             ref["body"]
           ) == ref["verifyGood"]

    assert WhatsApp.verify_webhook_signature(opts, %{"x-hub-signature-256" => "bad"}, ref["body"]) ==
             ref["verifyBad"]

    for expected <- ref["inbound"] do
      actual = WhatsApp.parse_inbound(opts, expected["payload"])

      actual =
        if Map.has_key?(expected, "receivedAt"),
          do: actual,
          else: Map.delete(actual, "receivedAt")

      assert actual == expected
    end
  end
end
