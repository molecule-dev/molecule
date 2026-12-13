defmodule Molecule.SessionTest do
  use ExUnit.Case, async: true
  alias Molecule.{Password, Session}

  test "bcrypt hashes interchange with the published provider" do
    password = "contract-ü-🔐"
    encoded = Password.hash(password)

    {json, 0} =
      System.cmd("node", [Path.expand("../../../reference/password.mjs", __DIR__), encoded])

    assert %{"matches" => true, "mismatch" => false, "encoded" => npm} = Jason.decode!(json)
    assert Password.compare(password, npm)
    refute Password.compare("wrong", npm)
    assert_raise ArgumentError, fn -> Password.hash(String.duplicate("ü", 37)) end
  end

  test "RS256 and HS256 require the configured algorithm, signature and expiration" do
    rsa = Session.keys("RS256", nil, nil)
    hmac = Session.keys("HS256", :crypto.strong_rand_bytes(48), nil)

    for {keys, other} <- [{rsa, hmac}, {hmac, rsa}] do
      token = Session.issue("user", "device", keys)
      assert {:ok, "user", "device", _} = Session.verify(token, keys)
      assert :error = Session.verify(token, other)
      assert :error = Session.verify("invalid", keys)
      {alg, private, _} = keys

      {_, expired} =
        JOSE.JWT.sign(private, %{"alg" => alg}, %{
          "userId" => "user",
          "deviceId" => "device",
          "iat" => 0,
          "exp" => 1
        })
        |> JOSE.JWS.compact()

      assert :error = Session.verify(expired, keys)
    end
  end
end
