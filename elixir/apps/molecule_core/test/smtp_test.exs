defmodule Molecule.SMTPTest do
  use ExUnit.Case
  alias Molecule.SMTP

  defp reference(args) do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/smtp.mjs", __DIR__) | args])
    Jason.decode!(raw)
  end

  defp error(e),
    do:
      Map.reject(
        %{"code" => e.code, "message" => e.message, "responseCode" => e.response_code},
        fn {_, v} -> is_nil(v) end
      )

  test "published SMTP config, OAuth2, redacted errors, message mapping and disconnection" do
    data = reference([])
    assert length(data["rows"]) == 7

    for row <- data["rows"] do
      e = assert_raise SMTP.Error, fn -> SMTP.connect_smtp(row["config"]) end
      assert error(e) == row["error"]
    end

    assert length(data["runs"]) == 3

    for run <- data["runs"] do
      assert SMTP.build_transport_options(run["config"]) == run["options"]

      transport = fn opts, op, arg ->
        assert opts == run["options"]
        step = Process.get(:step)

        if failure = step["failure"] do
          {:error,
           %{
             code: failure["code"],
             responseCode: failure["responseCode"],
             message: failure["message"]
           }}
        else
          case op do
            :send_mail ->
              assert arg == step["request"]

              {:ok,
               %{
                 "accepted" => ["x", %{"address" => "y"}],
                 "rejected" => [%{"address" => "z"}],
                 "response" => "250 sample value token value"
               }}

            :close ->
              send(self(), :closed)
              :ok

            :verify ->
              :ok
          end
        end
      end

      client = SMTP.connect_smtp(run["config"], transport)
      assert length(run["steps"]) == 22

      for step <- run["steps"] do
        Process.put(:step, step)

        result =
          try do
            v =
              case step["op"] do
                "sendMail" -> SMTP.send_mail(client, data["message"])
                "verify" -> SMTP.verify(client)
                "disconnect" -> SMTP.disconnect(client)
              end

            %{"value" => if(v != :ok, do: v)}
          rescue
            e in SMTP.Error -> %{"error" => error(e)}
          end

        assert result == Map.take(step, ~w(value error))
      end

      assert_received :closed
      refute_received :closed
    end
  end

  @tag :live
  test "published and native SMTP clients deliver the same envelope and MIME content to Mailpit" do
    subject = Ecto.UUID.generate()
    ref = reference([subject])
    client = SMTP.connect_smtp(%{"host" => "127.0.0.1", "port" => 1025})
    assert :ok = SMTP.verify(client)
    result = SMTP.send_mail(client, ref["message"])
    assert :ok = SMTP.disconnect(client)
    assert result["accepted"] == ref["result"]["accepted"]
    assert result["rejected"] == ref["result"]["rejected"]

    for r <- [result, ref["result"]] do
      assert String.starts_with?(r["response"], "250")
      assert String.ends_with?(r["messageId"], "@example.test>")
    end

    messages =
      Enum.find_value(1..20, fn _ ->
        Process.sleep(50)

        hits =
          Req.get!("http://127.0.0.1:8025/api/v1/messages").body["messages"]
          |> Enum.filter(&(&1["Subject"] == subject))

        if length(hits) == 2, do: hits
      end)

    assert length(messages) == 2

    for m <- messages do
      data = Req.get!("http://127.0.0.1:8025/api/v1/message/" <> m["ID"]).body
      assert String.trim(String.replace(data["Text"], "\r\n", "\n")) == "Hi\n.Line"
      assert String.trim(data["HTML"]) == "<b>Hi</b>"
      assert [%{"FileName" => "note.txt", "Size" => 4}] = data["Attachments"]
      assert Enum.map(data["To"], & &1["Address"]) == ref["message"]["to"]
      assert hd(data["Cc"])["Address"] == ref["message"]["cc"]
      assert hd(data["ReplyTo"])["Address"] == ref["message"]["replyTo"]
    end
  end
end
