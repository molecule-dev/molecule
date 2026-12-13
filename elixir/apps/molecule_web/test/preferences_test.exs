defmodule MoleculeWeb.PreferencesTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 18})
      |> put_req_header("content-type", "application/json")

    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    MoleculeWeb.Endpoint.call(conn, [])
  end

  alias Molecule.NotificationPreferences, as: Preferences

  test "published notification preferences defaults, validation, merging, isolation and channel lookups" do
    users =
      for user <- ~w(a b), into: %{} do
        signup =
          request(:post, "/api/users", %{
            email: Ecto.UUID.generate() <> "@example.test",
            name: "Ada",
            password: Ecto.UUID.generate()
          })

        assert signup.status == 201

        {user,
         %{
           id: Jason.decode!(signup.resp_body)["user"]["id"],
           token: signup.resp_cookies["token"].value
         }}
      end

    on_exit(fn ->
      Molecule.Database.delete_many("notifications_preferences", [
        %{
          "field" => "userId",
          "operator" => "in",
          "value" => Enum.map(Map.values(users), & &1.id)
        }
      ])
    end)

    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/preferences.mjs", __DIR__)])
    rows = Jason.decode!(raw)
    assert length(rows) == 18

    for row <- rows do
      user = users[row["user"]]
      method = if row["method"] == "put", do: :put, else: :get
      conn = request(method, "/api" <> row["path"], row["body"] || %{}, user && user.token)
      assert conn.status == row["status"]
      assert Jason.decode!(conn.resp_body) == row["result"]

      if user do
        assert Enum.map(~w(email sms inApp push), &Preferences.enabled?(user.id, "notes", &1)) ==
                 row["channels"]
      end
    end

    uid = users["a"].id
    channels = ~w(email sms push inApp)

    channels
    |> Task.async_stream(
      fn channel -> Preferences.update_preferences(uid, %{"race" => %{channel => false}}) end,
      max_concurrency: 4
    )
    |> Enum.each(fn result -> assert {:ok, _} = result end)

    assert Preferences.get_preferences(uid)["race"] == Map.new(channels, &{&1, false})
  end
end
