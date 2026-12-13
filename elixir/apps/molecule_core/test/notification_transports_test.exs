defmodule Molecule.NotificationTransportsTest do
  use ExUnit.Case

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/notifications.mjs", __DIR__)])
    %{npm: Jason.decode!(raw)}
  end

  defp json(v), do: v |> Jason.encode!() |> Jason.decode!()

  for mod <- [Molecule.Notifications.Slack, Molecule.Notifications.Webhook] do
    @mod mod
    @id mod.name()
    test "published #{@id} notification body, headers and delivery status", %{npm: npm} do
      ref = npm[@id]
      note = ref["note"]
      assert json(@mod.send([url: "", webhook_url: ""], note)) == ref["missing"]

      for call <- ref["calls"] do
        assert @id == call["name"]
        url = call["target"]

        opts = [
          plug: {Req.Test, @id},
          url: url,
          webhook_url: url,
          secret: call["secret"],
          timestamp: Jason.decode!(call["body"])["timestamp"]
        ]

        Req.Test.expect(@id, fn c ->
          assert Plug.Conn.request_url(c) == url
          assert c.method == call["method"]

          for {name, value} <- call["headers"],
              do: assert(Plug.Conn.get_req_header(c, String.downcase(name)) == [value])

          if call["secret"] == "",
            do: assert(Plug.Conn.get_req_header(c, "x-signature-256") == [])

          {:ok, body, c} = Plug.Conn.read_body(c)
          assert body == call["body"]
          Plug.Conn.send_resp(c, call["status"], "")
        end)

        assert json(@mod.send(opts, note)) == call["result"]
      end

      Req.Test.stub(@id, fn c -> Req.Test.transport_error(c, :econnrefused) end)
      url = "https://delivery.test/notify"

      assert json(
               @mod.send([url: url, webhook_url: url, secret: "", plug: {Req.Test, @id}], note)
             ) == ref["failed"]
    end
  end
end
