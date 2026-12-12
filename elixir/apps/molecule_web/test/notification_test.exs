defmodule MoleculeWeb.NotificationTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 19})
      |> put_req_header("content-type", "application/json")

    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    MoleculeWeb.Endpoint.call(conn, [])
  end

  alias Molecule.{NotificationCenter, Bond, Database}

  test "published notification inbox authorization, pagination, read status, preferences and deletion" do
    tokens =
      for _ <- 1..2, into: %{} do
        signup =
          request(:post, "/api/users", %{
            email: Ecto.UUID.generate() <> "@example.test",
            name: "Ada",
            password: Ecto.UUID.generate()
          })

        assert signup.status == 201
        {Jason.decode!(signup.resp_body)["user"]["id"], signup.resp_cookies["token"].value}
      end

    users = Map.keys(tokens)

    prev = Bond.get("notification-center")
    NotificationCenter.set_provider(NotificationCenter.Database)

    on_exit(fn ->
      if prev,
        do: Bond.bond("notification-center", prev),
        else: Bond.unbond("notification-center")

      for table <- ~w(notification_preferences notifications),
          do:
            Database.delete_many(table, [
              %{"field" => "user_id", "operator" => "in", "value" => users}
            ])
    end)

    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/inbox.mjs", __DIR__) | users])
    %{"sent" => sent, "rows" => rows} = Jason.decode!(raw)
    assert length(rows) == 29
    actual = NotificationCenter.send(hd(users), Map.take(sent, ~w(type title body data)))

    for row <- [actual, sent] do
      assert {:ok, _} = Ecto.UUID.cast(row["id"])
      assert {:ok, _, 0} = DateTime.from_iso8601(row["createdAt"])
    end

    rows =
      Jason.encode!(rows)
      |> String.replace(sent["id"], actual["id"])
      |> String.replace(sent["createdAt"], actual["createdAt"])
      |> Jason.decode!()

    for c <- rows do
      method = String.to_existing_atom(c["method"])

      path =
        "/api" <>
          c["path"] <> if(method == :get, do: "?" <> URI.encode_query(c["input"]), else: "")

      conn =
        request(method, path, if(method == :get, do: %{}, else: c["input"]), tokens[c["userId"]])

      assert conn.status == c["status"]

      if conn.status == 204,
        do: assert(conn.resp_body == ""),
        else: assert(Jason.decode!(conn.resp_body) == c["result"])
    end
  end
end
