defmodule MoleculeWeb.OAuthTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn
  alias Molecule.{Accounts, Bond, Database, OAuth}
  @behaviour OAuth
  def server_name, do: "fixture"

  def get_authorize_url(opts, params) do
    unless opts[:disabled], do: "https://example.org?" <> URI.encode_query(params)
  end

  def verify(opts, code, proof, uri) do
    send(self(), {:verified, proof, uri})

    if code != "invalid" do
      %{
        oauthId: opts[:id] <> code,
        oauthServer: server_name(),
        email: opts[:email],
        emailVerified: true,
        oauthData: %{"private" => "hidden"},
        username: "__Test+user@example.org",
        bio: "Hello"
      }
    end
  end

  setup do
    original = System.get_env("APP_ORIGIN")
    System.put_env("APP_ORIGIN", "https://app.example.org")
    id = Ecto.UUID.generate()
    email = id <> "@example.test"
    OAuth.register(__MODULE__, email: email, id: id)
    Bond.bond("oauth", "disabled", {__MODULE__, [disabled: true]})

    on_exit(fn ->
      Bond.unbond("oauth", "fixture")
      Bond.unbond("oauth", "disabled")

      if original,
        do: System.put_env("APP_ORIGIN", original),
        else: System.delete_env("APP_ORIGIN")
    end)

    %{email: email, id: id}
  end

  defp start(name, path) do
    conn(:get, "/api/users/oauth/" <> name <> "?redirect_to=" <> URI.encode_www_form(path))
    |> MoleculeWeb.Endpoint.call([])
  end

  defp login(body, cookies) do
    conn =
      conn(:post, "/api/users/log-in/oauth", Jason.encode!(body))
      |> put_req_header("content-type", "application/json")

    Enum.reduce(cookies, conn, fn {name, value}, acc -> put_req_cookie(acc, name, value) end)
    |> MoleculeWeb.Endpoint.call([])
  end

  defp cookies(conn), do: Map.new(conn.resp_cookies, fn {name, c} -> {name, c.value} end)

  defp grant(code) do
    c = start("fixture", "/signin") |> cookies()

    login(
      %{
        code: code,
        server: "fixture",
        state: c["oauth_state"],
        codeVerifier: "ignored",
        redirect_uri: "https://untrusted.example"
      },
      c
    )
  end

  test "OAuth initiation, cookie flags and callback failures match published user handlers", %{
    email: email,
    id: id
  } do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/oauth-user.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert ref["oauthAuthorize"] == %{"path" => "/api/users/oauth/:provider", "method" => "get"}
    assert ref["logInOAuth"] == %{"path" => "/api/users/log-in/oauth", "method" => "post"}

    for key <- ~w(missing disabled fixture) do
      resp = start(key, "/signin")
      expected = ref[key]
      assert resp.status == expected["res"]["statusCode"]
      if resp.status != 302, do: assert(Jason.decode!(resp.resp_body) == expected["res"]["body"])
      assert Map.keys(resp.resp_cookies) == Map.keys(expected["cookies"])

      for {name, opts} <- expected["cookies"] do
        c = resp.resp_cookies[name]
        assert c.http_only == opts["httpOnly"]
        assert c.secure == opts["secure"]
        assert c.max_age * 1000 == opts["maxAge"]
        assert c.path == opts["path"]
        assert String.downcase(c.same_site) == opts["sameSite"]
      end
    end

    repo = Database.repo()
    repo.insert!(%Accounts.User{id: id, email: email, email_verified: true})

    repo.insert!(%Accounts.User{
      id: Ecto.UUID.generate(),
      oauth_id: id <> "factor",
      oauth_server: "fixture",
      active_factor: "protected"
    })

    for row <- ref["cases"] do
      res = login(row["body"], %{"oauth_state" => "correct"})
      assert res.status == row["response"]["statusCode"]
      assert Jason.decode!(res.resp_body) == row["response"]["body"]
      assert Enum.sort(Map.keys(res.resp_cookies)) == Enum.sort(Enum.uniq(row["clear"]))
      for {_, cookie} <- res.resp_cookies, do: assert(cookie.max_age == 0)
    end
  end

  test "PKCE binds the browser redirect and a returning grant to one user" do
    for path <- ["//bad.example", "/\\evil", "https://example.org", "/signin"] do
      response = start("fixture", path)
      c = cookies(response)
      [url] = get_resp_header(response, "location")
      query = URI.decode_query(URI.parse(url).query)
      assert c["oauth_state"] =~ ~r/^[a-f0-9]{64}$/
      assert query["state"] == c["oauth_state"]

      assert query["codeChallenge"] ==
               Base.url_encode64(:crypto.hash(:sha256, c["oauth_verifier"]), padding: false)

      assert query["codeChallengeMethod"] == "S256"

      assert query["redirectUri"] ==
               "https://app.example.org" <> if(path == "/signin", do: path, else: "")
    end

    first = grant("accepted")
    assert first.status == 200
    assert_received {:verified, proof, "https://app.example.org/signin"}
    assert byte_size(proof) == 43
    assert first.resp_cookies["token"].http_only

    assert %{"props" => %{"id" => id, "username" => "Testuser" <> _, "emailVerified" => true}} =
             Jason.decode!(first.resp_body)

    refute String.contains?(first.resp_body, ["oauthId", "oauthData", "hidden", "accessToken"])
    assert %{"props" => %{"id" => ^id}} = Jason.decode!(grant("accepted").resp_body)
    assert grant("other").status == 409
  end

  test "verified email claim removes stale credentials and devices", %{email: email} do
    attrs = %{"email" => email, "password" => Ecto.UUID.generate()}
    {:ok, {user, token}} = Accounts.register(attrs)
    assert {:ok, _, _, _} = Accounts.authenticate(token)
    resp = grant("claim")
    assert resp.status == 200
    assert Jason.decode!(resp.resp_body)["props"]["id"] == user.id
    assert :error == Accounts.authenticate(token)
    assert {:error, {403, "invalidCredentials"}} = Accounts.login(attrs)
    assert {:ok, _, _, _} = Accounts.authenticate(resp.resp_cookies["token"].value)
  end
end
