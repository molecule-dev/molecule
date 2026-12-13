defmodule Molecule.SmsTest do
  use ExUnit.Case

  for {kind, provider, n} <- [
        {"twilio", Molecule.Sms.Twilio, 31},
        {"vonage", Molecule.Sms.Vonage, 12}
      ] do
    test "published #{kind} SDK requests, scheduling, delivery states and failed bulk recipients" do
      check(unquote(kind), unquote(provider), unquote(n))
    end
  end

  defp check(kind, mod, n) do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/sms.mjs", __DIR__), kind])
    rows = Jason.decode!(raw)
    assert length(rows) == n

    for row <- rows do
      id = make_ref()
      Process.put(id, row["requests"])

      plug = fn conn ->
        [next | rest] = Process.get(id)
        {:ok, body, conn} = Plug.Conn.read_body(conn)

        parsed =
          cond do
            body == "" -> nil
            kind == "twilio" -> URI.decode_query(body)
            true -> Jason.decode!(body)
          end

        assert [
                 conn.method,
                 Plug.Conn.request_url(conn),
                 List.first(Plug.Conn.get_req_header(conn, "authorization")),
                 parsed
               ] == next

        Process.put(id, rest)

        conn
        |> Plug.Conn.put_resp_content_type("application/json")
        |> Plug.Conn.send_resp(200, Jason.encode!(row["result"]))
      end

      config = row["options"]

      opts = [
        account_sid: config["accountSid"] || "ACfixture",
        auth_token: config["authToken"] || "fixture",
        api_key: config["apiKey"] || "key",
        api_secret: config["apiSecret"] || "fixture",
        default_from: config["defaultFrom"] || "456",
        plug: plug
      ]

      actual =
        try do
          value =
            apply(mod, row["op"] |> Macro.underscore() |> String.to_existing_atom(), [
              opts | row["args"]
            ])

          {:ok, Jason.decode!(Jason.encode!(value))}
        rescue
          e in [ArgumentError, RuntimeError] -> {:error, e.message}
        end

      expected = if row["error"], do: {:error, row["error"]}, else: {:ok, row["value"]}
      assert actual == expected
      assert Process.delete(id) == []
    end
  end
end
