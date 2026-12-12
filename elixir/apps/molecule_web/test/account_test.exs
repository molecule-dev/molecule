defmodule MoleculeWeb.AccountTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> put_req_header("content-type", "application/json")

    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    MoleculeWeb.Endpoint.call(conn, [])
  end

  test "cookie restore, self authorization, password rotation and revocation" do
    credentials = %{
      email: Ecto.UUID.generate() <> "@example.test",
      name: "Ada",
      password: Ecto.UUID.generate()
    }

    signup = request(:post, "/api/users", credentials)
    assert signup.status == 201
    assert %{http_only: true, same_site: "Lax", value: first} = signup.resp_cookies["token"]
    assert %{value: "1", http_only: false} = signup.resp_cookies["mol_auth"]
    assert %{"user" => %{"id" => id}, "accessToken" => ^first} = Jason.decode!(signup.resp_body)
    assert request(:post, "/api/users", credentials).status == 403
    restored = request(:get, "/api/users/me", %{}, first)
    assert restored.status == 200
    refute Map.has_key?(Jason.decode!(restored.resp_body), "accessToken")
    refute String.contains?(restored.resp_body, "password")
    assert request(:patch, "/api/users/other", %{name: "x"}, first).status == 403
    second = request(:post, "/api/users/log-in", credentials).resp_cookies["token"].value
    data = %{currentPassword: credentials.password, newPassword: Ecto.UUID.generate()}
    assert request(:patch, "/api/users/#{id}/password", data, first).status == 200
    assert request(:get, "/api/users/me", %{}, second).status == 401
    assert request(:post, "/api/users/logout", %{}, first).status == 200
    assert request(:get, "/api/users/me", %{}, first).status == 401
  end

  test "published user read and delete enforce self access and revoke all devices" do
    credentials = %{
      email: Ecto.UUID.generate() <> "@example.test",
      name: "Ada",
      password: Ecto.UUID.generate()
    }

    signup = request(:post, "/api/users", credentials)
    first = signup.resp_cookies["token"].value
    second = request(:post, "/api/users/log-in", credentials).resp_cookies["token"].value
    user = Jason.decode!(signup.resp_body)["props"]
    id = user["id"]
    comment = Molecule.Comment.create(id, "note", "private")
    script = Path.expand("../../../reference/user.mjs", __DIR__)
    {raw, 0} = System.cmd("node", [script, Jason.encode!(user)])
    ref = Jason.decode!(raw)
    Molecule.Bond.bond("analytics", %{track: fn e -> send(self(), {:tracked, e}) end})
    on_exit(fn -> Molecule.Bond.unbond("analytics") end)

    for {handler, method} <- [{"read", :get}, {"del", :delete}] do
      route = ref[handler]
      assert route["method"] == Atom.to_string(method)
      assert request(method, route["path"], %{}).status == 401
      assert request(method, "/api/users/other", %{}, first).status == 403
      response = request(method, route["path"], %{}, first)
      assert response.status == route["statusCode"]
      assert Jason.decode!(response.resp_body) == route["body"]
    end

    assert_received {:tracked, event}
    assert Jason.decode!(Jason.encode!(event)) == List.last(ref["deleted"])
    assert is_nil(Molecule.Comment.get(id, comment.id))
    assert request(:get, "/api/users/me", %{}, first).status == 401
    assert request(:get, "/api/users/me", %{}, second).status == 401
    assert request(:post, "/api/users/log-in", credentials).status == 403

    for [body, expected] <- ref["cases"] do
      response = request(:post, "/api/users/log-in", body)
      assert response.status == expected["statusCode"]
      assert Jason.decode!(response.resp_body) == expected["body"]
    end
  end

  defmodule ClockProvider do
    @behaviour Molecule.TwoFactor
    alias Molecule.TwoFactor.TOTP
    @impl true
    def generate_secret(opts), do: opts["secret"]
    @impl true
    def get_urls(_, params), do: TOTP.get_urls([], params)
    @impl true
    def verify(opts, params), do: TOTP.verify([clock: fn :second -> opts["epoch"] end], params)
  end

  test "published two-factor actions, single-use login, concurrent replay and disable" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/factors.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    on_exit(fn -> Molecule.Bond.unbond("two-factor") end)
    Molecule.TwoFactor.set_provider(ClockProvider, ref)

    credentials = %{
      email: Ecto.UUID.generate() <> "@example.test",
      password: Ecto.UUID.generate()
    }

    signup = request(:post, "/api/users", credentials)
    first = signup.resp_cookies["token"].value
    id = Jason.decode!(signup.resp_body)["props"]["id"]
    path = "/api" <> String.replace(ref["route"]["path"], ":id", id)
    assert ref["route"]["method"] == "post"

    for [body, expected] <- ref["cases"] do
      response = request(:post, path, body, first)
      assert response.status == expected["statusCode"]
      actual = Jason.decode!(response.resp_body)

      if body["action"] == "setup" do
        assert response.status == 200
        assert actual["keyUrl"] == String.replace(expected["body"]["keyUrl"], "demo", id)
        assert actual["secret"] == expected["body"]["secret"]
        assert "data:image/png;base64," <> _ = actual["QRImageUrl"]
      else
        assert actual == expected["body"]
      end
    end

    me = request(:get, "/api/users/me", %{}, first)

    assert %{"twoFactorEnabled" => true, "hasPendingTwoFactor" => false} =
             Jason.decode!(me.resp_body)

    refute String.contains?(me.resp_body, ref["secret"])
    login = fn attrs -> request(:post, "/api/users/log-in", attrs) end
    challenge = login.(credentials)
    assert challenge.status == 206
    assert Jason.decode!(challenge.resp_body) == %{"twoFactorRequired" => true}
    assert challenge.resp_cookies == %{}
    [used, fresh, disable] = ref["codes"]
    assert login.(Map.put(credentials, :twoFactorToken, used)).status == 403

    statuses =
      1..2
      |> Task.async_stream(
        fn _ -> login.(Map.put(credentials, :twoFactorToken, fresh)).status end,
        timeout: 30_000
      )
      |> Enum.map(fn {:ok, status} -> status end)
      |> Enum.sort()

    assert statuses == [200, 403]
    Molecule.TwoFactor.set_provider(ClockProvider, Map.update!(ref, "epoch", &(&1 + 60)))
    disabled = request(:post, path, %{action: "disable", token: disable}, first)
    assert Jason.decode!(disabled.resp_body) == %{"twoFactorEnabled" => false}
    assert login.(credentials).status == 200
  end

  test "deny cross-origin browser writes and short passwords" do
    rejected =
      conn(:post, "/api/users", "{}")
      |> put_req_header("origin", "https://untrusted.invalid")
      |> MoleculeWeb.Endpoint.call([])

    assert rejected.status == 403
    invalid = request(:post, "/api/users", %{password: "short"})
    assert invalid.status == 400
    assert Jason.decode!(invalid.resp_body)["errorKey"] == "user.error.passwordTooShort"
  end

  test "published model list enforces authentication and named provider filtering" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/model-list.mjs", __DIR__)])
    expected = Jason.decode!(json)

    account = %{
      "email" => Ecto.UUID.generate() <> "@example.test",
      "password" => Ecto.UUID.generate()
    }

    {:ok, {_, token}} = Molecule.Accounts.register(account)

    call = fn credential ->
      response = request(:get, "/api/ai/models", %{}, credential)
      %{"status" => response.status, "body" => Jason.decode!(response.resp_body)}
    end

    assert call.(nil) == expected["denied"]
    assert call.(token) == expected["empty"]
    Molecule.Bond.bond("ai", "openai", {Molecule.AI.Compatible, [provider: "openai"]})
    on_exit(fn -> Molecule.Bond.unbond("ai", "openai") end)
    assert call.(token) == expected["allowed"]
    assert expected["allowed"]["body"]["models"] != []
  end
end
