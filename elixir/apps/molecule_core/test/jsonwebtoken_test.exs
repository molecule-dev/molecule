defmodule Molecule.JsonWebTokenTest do
  use ExUnit.Case, async: true
  alias Molecule.JWT.JsonWebToken, as: JWT
  defp json(v), do: Jason.decode!(Jason.encode!(v))
  @tag :tmp_dir
  test "published jsonwebtoken exchanges twelve algorithms and enforces claim and key options", %{
    tmp_dir: dir
  } do
    secret = Base.url_encode64(:crypto.strong_rand_bytes(64))
    hmac = JOSE.JWK.from_oct(secret)
    rsa = JOSE.JWK.generate_key({:rsa, 2048})

    rows =
      for alg <- JWT.algorithms() do
        key =
          case alg do
            "HS" <> _ ->
              hmac

            "ES" <> bits ->
              JOSE.JWK.generate_key({:ec, "P-" <> if(bits == "512", do: "521", else: bits)})

            _ ->
              rsa
          end

        public = unless key == hmac, do: elem(JOSE.JWK.to_pem(JOSE.JWK.to_public(key)), 1)

        opts = %{
          algorithm: alg,
          expiresIn: "2h",
          notBefore: "-10s",
          audience: ["web", "mobile"],
          issuer: "test",
          subject: "u",
          jwtid: "test-id",
          keyid: "k1",
          header: %{custom: "data"}
        }

        token = JWT.sign!(%{data: 7}, opts, key)
        %{token: token, algorithm: alg, options: opts, publicKey: public}
      end

    path = Path.join(dir, "fixture.json")
    File.write!(path, Jason.encode!(%{secret: secret, rows: rows}))
    File.chmod!(path, 0o600)

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/jsonwebtoken.mjs", __DIR__), path])

    File.rm!(path)
    n = Jason.decode!(raw)
    assert length(n["rows"]) == 12

    for {item, row} <- Enum.zip(rows, n["rows"]) do
      assert item.algorithm == row["algorithm"]
      assert json(JWT.decode(item.token, %{complete: true})) == row["verified"]
      key = if row["publicKey"], do: JOSE.JWK.from_pem(row["publicKey"]), else: hmac
      result = JWT.verify!(row["token"], row["verifyOptions"], key)
      assert json(result) == json(JWT.decode(row["token"], %{complete: true}))
      assert result.payload == row["verified"]["payload"]
      assert result.header == row["verified"]["header"]
    end

    t = Enum.find(rows, &(&1.algorithm == "HS256")).token

    for [opts, msg] <- n["verify"],
        do: assert_raise(ArgumentError, msg, fn -> JWT.verify!(t, opts, hmac) end)

    for [opts, msg] <- n["sign"],
        do: assert_raise(ArgumentError, msg, fn -> JWT.sign!(%{}, opts, hmac) end)

    for [token, opts, msg, payload] <- n["time"] do
      assert_raise ArgumentError, msg, fn -> JWT.verify!(token, opts, hmac) end
      assert JWT.verify!(token, %{clockTolerance: 120}, hmac) == payload
    end

    assert_raise ArgumentError, hd(n["missing"]), fn -> JWT.sign!(%{}, %{}, nil) end
    assert_raise ArgumentError, List.last(n["missing"]), fn -> JWT.verify!(t, %{}, nil) end
    assert :error = JWT.verify({"RS256", nil, hmac}, t)
  end
end
