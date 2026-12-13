defmodule Molecule.ResendTest do
  use ExUnit.Case
  alias Molecule.Email.Resend

  test "published Resend addresses, attachments, credentials, response ids, delivery errors and header validation" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/resend.mjs", __DIR__)])
    rows = Jason.decode!(raw)
    assert length(rows) == 13

    for row <- rows do
      plug = fn c ->
        {:ok, body, c} = Plug.Conn.read_body(c)

        send(
          self(),
          {:request, c.method, c.host, c.request_path,
           Plug.Conn.get_req_header(c, "authorization"), Jason.decode!(body)}
        )

        data = if is_binary(row["body"]), do: row["body"], else: Jason.encode!(row["body"])
        Plug.Conn.send_resp(c, row["status"], data)
      end

      opts = [
        plug: plug,
        base_url: "https://fixture.invalid///",
        token: row["key"],
        from: row["from"]
      ]

      message = row["message"] |> Jason.encode!() |> Jason.decode!(keys: :atoms)
      result = Resend.deliver(opts, message)

      if err = row["error"] do
        assert {:error, %Resend.Error{} = e} = result
        assert e.message == err["message"]
        assert e.status == err["status"]
        assert e.code == err["code"]
        assert Jason.decode!(Jason.encode!(e.body)) == err["body"]
      else
        assert {:ok, actual} = result
        assert Jason.decode!(Jason.encode!(actual)) == row["value"]
      end

      if req = row["request"] do
        assert_received {:request, "POST", "fixture.invalid", "/emails", [auth], body}
        assert auth == req["auth"]
        assert req["method"] == "POST"
        assert req["redirect"] == "error"
        assert body == req["body"]
      end

      refute_received {:request, _, _, _, _, _}
    end
  end
end
