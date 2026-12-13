defmodule MoleculeWeb.DeviceTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 20})
      |> put_req_header("content-type", "application/json")

    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    MoleculeWeb.Endpoint.call(conn, [])
  end

  alias Molecule.{Devices, Push, Bond, Session}
  def get_public_key(key), do: key
  defp normalize(rows) when is_list(rows), do: Enum.map(rows, &normalize/1)

  defp normalize(row) when is_map(row) do
    Map.new(row, fn
      {key, stamp} when key in ~w(createdAt updatedAt) ->
        assert {:ok, _, 0} = DateTime.from_iso8601(stamp)
        {key, :date}

      {k, v} ->
        {k, normalize(v)}
    end)
  end

  defp normalize(v), do: v

  test "published device inventory, named reuse, subscription validation, push keys and revocation" do
    credentials = %{
      email: Ecto.UUID.generate() <> "@example.test",
      name: "Ada",
      deviceName: "Browser",
      password: Ecto.UUID.generate()
    }

    signup = request(:post, "/api/users", credentials)
    assert signup.status == 201
    token = signup.resp_cookies["token"].value
    assert {:ok, uid, did, _} = Session.verify(token)

    foreign =
      request(:post, "/api/users", %{credentials | email: Ecto.UUID.generate() <> "@example.test"}).resp_cookies[
        "token"
      ].value

    for method <- [:get, :patch, :delete] do
      assert request(method, "/api/devices/" <> did, %{name: "Stolen"}, foreign).status == 403
    end

    assert Devices.find(uid, did).name == "Browser"
    other = Devices.create_or_update(uid, "Other")
    assert did == Devices.create_or_update(uid, "Browser")

    assert {:ok, ^uid, ^did, _} =
             Session.verify(
               request(:post, "/api/users/log-in", credentials).resp_cookies["token"].value
             )

    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/device.mjs", __DIR__), uid])
    ref = Jason.decode!(raw)
    assert ref["deviceId"] == ref["existing"]

    data =
      raw
      |> String.replace(ref["deviceId"], did)
      |> String.replace(ref["other"], other)
      |> Jason.decode!()

    assert length(data["rows"]) == 30
    old = Push.get_provider()
    owner = self()
    off = Devices.on_revoked(fn id -> send(owner, {:revoked, id}) end)

    on_exit(fn ->
      off.()
      if old, do: Push.set_provider(old), else: Bond.unbond("push-notifications")
    end)

    Bond.unbond("push-notifications")

    for {row, index} <- Enum.with_index(data["rows"]) do
      if index == 1, do: Push.set_provider({__MODULE__, nil})
      if index == 2, do: Push.set_provider({__MODULE__, "fixture-key"})
      method = String.to_existing_atom(row["method"])

      path =
        "/api" <>
          row["path"] <>
          if(method == :get, do: "?" <> Plug.Conn.Query.encode(row["input"]), else: "")

      conn =
        request(
          method,
          path,
          if(method == :get, do: %{}, else: row["input"]),
          if(index > 2, do: token)
        )

      assert conn.status == row["statusCode"]
      assert normalize(Jason.decode!(conn.resp_body)) == normalize(row["body"])

      if row["input"]["hasPushSubscription"] === true do
        assert [%{"id" => ^did, "pushPlatform" => "fcm"}] =
                 Devices.get_with_push_subscription(uid)
      end
    end

    assert Devices.get_with_push_subscription(uid) == []
    assert [Devices.exists?(did), Devices.exists?(other)] == data["exists"]
    assert request(:get, "/api/devices", %{}).status == 401
    assert request(:get, "/api/devices/" <> other, %{}, token).status == 403
    Devices.watch(did)
    Devices.delete_others_by_user_id(uid, did)
    assert_received {:recheck_device, ^did}
    assert {:ok, :socket} = MoleculeWeb.Realtime.handle_info({:recheck_device, did}, :socket)
    assert Devices.exists?(did)
    Devices.delete_by_user_id(uid)
    assert_received {:recheck_device, ^did}

    assert {:stop, :normal, :socket} =
             MoleculeWeb.Realtime.handle_info({:recheck_device, did}, :socket)

    for id <- data["revocations"], do: assert_received({:revoked, ^id})
    off.()
    Devices.delete(other)
    refute_received {:revoked, _}
    assert request(:get, "/api/users/me", %{}, token).status == 401
  end
end
