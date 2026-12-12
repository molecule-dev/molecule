defmodule Molecule.JWT.KeysTest do
  use ExUnit.Case
  alias Molecule.{JWT, Session}
  alias Molecule.JWT.Keys

  defp ref(dir, mode) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/keys.mjs", __DIR__), dir, mode])

    Jason.decode!(raw)
  end

  @tag :tmp_dir
  test "published JWT keys persist across runtimes and production refuses ephemeral signing", %{
    tmp_dir: dir
  } do
    old = JWT.provider!()
    on_exit(fn -> Molecule.Bond.bond("jwt", old) end)
    env = %{"JWT_KEYS_DIR" => dir}

    assert_raise ArgumentError, ref(dir, "production")["error"], fn ->
      Keys.load(Map.put(env, "NODE_ENV", "production"))
    end

    for mode <- ["test", "development"] do
      opts = Map.put(env, "NODE_ENV", mode)
      if mode == "test", do: Keys.load(opts)
      n = ref(dir, mode)
      pair = Keys.load(opts)
      assert Keys.load(opts) == pair

      assert Keys.load(%{"JWT_PRIVATE_KEY" => String.replace(pair.privateKey, "\n", "\\n")}).publicKey ==
               pair.publicKey

      assert n["format"] == "-----BEGIN PRIVATE KEY-----"
      assert n["mode"] == 0o600
      assert n["payload"]["exp"] - n["payload"]["iat"] == n["ttl"]
      keys = Session.keys("RS256", pair.privateKey, pair.publicKey)
      assert Session.keys("RS256", pair.privateKey, nil) == keys
      assert Session.keys("RS256", String.replace(pair.privateKey, "\n", "\\n"), nil) == keys
      JWT.set_provider(JWT.JsonWebToken, keys)
      defaults = JWT.defaults(%{"JWT_EXPIRES_TIME" => "120", "JWT_REFRESH_TIME" => "80"})
      assert defaults == %{algorithm: "RS256", expiresIn: n["ttl"], refreshTime: n["refresh"]}
      assert JWT.verify!(n["token"]) == n["payload"]
      assert JWT.decode(n["token"], %{complete: true}).payload == n["payload"]
      signed = JWT.sign!(%{"value" => 42}, %{expiresIn: n["ttl"]})
      p = JWT.verify!(signed)
      assert p["exp"] - p["iat"] == n["ttl"] and p["value"] == 42
      assert JWT.verify(n["token"], keys) == {:ok, n["payload"]}
    end
  end
end
