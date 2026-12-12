defmodule Molecule.TokensTest do
  use ExUnit.Case, async: true
  alias Molecule.{JWT, Session}
  alias Molecule.JWT.WebCrypto
  @tag :tmp_dir
  test "RS256 and HS256 sessions interchange with npm and reject invalid claims", %{tmp_dir: dir} do
    rsa = Session.keys("RS256", nil, nil)
    {_, public} = JOSE.JWK.to_pem(elem(rsa, 2))
    secret = Base.url_encode64(:crypto.strong_rand_bytes(48))
    web = {WebCrypto, WebCrypto.new(secret, 120)}

    input = %{
      rsa: Session.issue("user", "device", rsa),
      public: public,
      secret: secret,
      hmac: Session.issue("user", "device", web)
    }

    path = Path.join(dir, "fixture.json")
    File.write!(path, Jason.encode!(input))
    File.chmod!(path, 0o600)
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/tokens.mjs", __DIR__), path])
    ref = Jason.decode!(json)
    assert ref["verified"] == JWT.decode(input.rsa)
    assert ref["conventional"] == ref["hmac"]
    assert ref["hmac"] == WebCrypto.decode(input.hmac)
    assert ref["hmac"]["exp"] - ref["hmac"]["iat"] == 120
    remote = {"RS256", nil, JOSE.JWK.from_pem(ref["publicKey"])}
    assert {:ok, "user", "device", _} = Session.verify(ref["rsa"], remote)
    assert {:ok, "user", "device", _} = Session.verify(ref["signed"], web)
    assert {:ok, claims} = JWT.verify(ref["signed"], web)
    assert Map.take(claims, ~w(userId deviceId id)) == ref["claims"]
    assert claims == ref["decoded"]
    assert WebCrypto.decode("invalid") == ref["invalid"]
    assert ref["rejected"] == List.duplicate(true, 5)

    for token <- [ref["expired"], ref["future"], ref["wrongType"], ref["rsa"], "invalid"] do
      assert :error = JWT.verify(token, web)
    end

    errors =
      for {key, ttl} <- [{"short", 120}, {secret, -1}, {secret, 0}, {secret, 1.2}] do
        error = assert_raise ArgumentError, fn -> WebCrypto.new(key, ttl) end
        error.message
      end

    assert errors == ref["failures"]
  end
end
