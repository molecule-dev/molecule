defmodule Molecule.EmailHTTPTest do
  use ExUnit.Case
  alias Molecule.Email.{SendGrid, Mailgun, HTTP}

  test "published SendGrid recipients, inline content, sandbox, header validation and status codes" do
    check("sendgrid", SendGrid)
  end

  test "published Mailgun envelopes, inline files, sandbox mode, header validation and status codes" do
    check("mailgun", Mailgun)
  end

  defp decode("sendgrid", conn), do: conn.body_params

  defp decode("mailgun", conn) do
    Map.new(conn.body_params, fn
      {key, %Plug.Upload{} = file} ->
        {key,
         %{
           "name" => file.filename,
           "type" => file.content_type,
           "data" => Base.encode64(File.read!(file.path))
         }}

      field ->
        field
    end)
  end

  defp check(kind, module) do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/mail-http.mjs", __DIR__)])
    rows = Enum.filter(Jason.decode!(raw), &(&1["kind"] == kind))
    assert length(rows) == 16

    for row <- rows do
      plug = fn c ->
        req = row["request"]
        assert c.request_path == req["path"]
        assert c.method == req["method"]
        assert c.host == "fixture.invalid"

        expected =
          if kind == "mailgun",
            do: Map.new(req["body"], fn [k, v] -> {k, v} end),
            else: req["body"]

        assert decode(kind, c) == expected

        auth =
          if kind == "mailgun",
            do: "Basic " <> Base.encode64("api:fixture"),
            else: "Bearer fixture"

        assert Plug.Conn.get_req_header(c, "authorization") == [auth]
        send(self(), :called)

        c
        |> Plug.Conn.put_resp_header("x-message-id", "sent")
        |> Plug.Conn.put_status(row["status"])
        |> Req.Test.json(%{
          id: "sent",
          message:
            if(row["testMode"] and row["status"] == 403,
              do: "sandbox recipients denied",
              else: "Queued"
            )
        })
      end

      opts = [
        plug: plug,
        token: if(row["missing"], do: "", else: "fixture"),
        test_mode: row["testMode"],
        domain: "example.test",
        base_url: "https://fixture.invalid",
        host: "fixture.invalid"
      ]

      msg = row["message"] |> Jason.encode!() |> Jason.decode!(keys: :atoms)
      result = module.deliver(opts, msg)

      if error = row["error"] do
        assert {:error, %HTTP.Error{} = e} = result
        assert e.message == error["message"]
        assert e.status == error["status"]
        assert e.error_key == error["errorKey"]
        assert e.status_code == error["statusCode"]
      else
        assert {:ok, actual} = result

        expected =
          if row["value"]["response"] == "sandbox-test-mode" do
            for id <- [row["value"]["messageId"], actual.messageId],
                do: assert(Regex.match?(~r/^<sandbox-\d{13}-[a-z0-9]{8}@example\.test>$/, id))

            Map.put(row["value"], "messageId", actual.messageId)
          else
            row["value"]
          end

        assert Jason.decode!(Jason.encode!(actual)) == expected
      end

      if row["request"], do: assert_received(:called), else: refute_received(:called)
    end
  end

  test "Mailgun sandbox rejection is never treated as success on production domains" do
    plug = fn c ->
      c |> Plug.Conn.put_status(403) |> Req.Test.json(%{message: "sandbox recipients only"})
    end

    opts = [
      token: "fixture",
      domain: "example.test",
      host: "fixture.invalid",
      plug: plug,
      test_mode: false
    ]

    m = %{from: "a@example.test", to: "b@example.test", subject: "Hello", text: "Hi"}
    assert {:error, %HTTP.Error{status: 403}} = Mailgun.deliver(opts, m)

    assert {:ok, %{response: "sandbox-test-mode", messageId: "<sandbox-" <> _}} =
             Mailgun.deliver(Keyword.put(opts, :domain, "sandbox01.mailgun.org"), m)
  end
end
