defmodule Molecule.Session do
  @moduledoc "Session JWTs with a fixed algorithm per configured key pair."
  def keys("HS256", secret, _) when is_binary(secret) and byte_size(secret) >= 32 do
    key = JOSE.JWK.from_oct(secret)
    {"HS256", key, key}
  end

  def keys("RS256", nil, nil) do
    private = JOSE.JWK.generate_key({:rsa, 2048})
    {"RS256", private, JOSE.JWK.to_public(private)}
  end

  def keys("RS256", private, nil) when is_binary(private) do
    signing = JOSE.JWK.from_pem(String.replace(private, "\\n", "\n"))
    {"RS256", signing, JOSE.JWK.to_public(signing)}
  end

  def keys("RS256", private, public) when is_binary(private) and is_binary(public) do
    signing = JOSE.JWK.from_pem(String.replace(private, "\\n", "\n"))
    checking = JOSE.JWK.from_pem(String.replace(public, "\\n", "\n"))
    true = JOSE.JWK.to_public(signing) == checking
    {"RS256", signing, checking}
  end

  def keys("HS" <> bits = algorithm, secret, _)
      when bits in ["384", "512"] and is_binary(secret) and byte_size(secret) >= 32 do
    key = JOSE.JWK.from_oct(secret)
    {Molecule.JWT.JsonWebToken, {algorithm, key, key}}
  end

  def keys(<<prefix::binary-size(2), _::binary>> = algorithm, private, public)
      when prefix in ["RS", "PS", "ES"] and is_binary(private) do
    unless algorithm in Molecule.JWT.JsonWebToken.algorithms(),
      do: raise(ArgumentError, "Unsupported JWT algorithm")

    {_, signing, checking} = keys("RS256", private, public)
    {Molecule.JWT.JsonWebToken, {algorithm, signing, checking}}
  end

  def lifetime, do: Application.get_env(:molecule_core, :lifetime, 604_800)

  def issue(user_id, device_id, keys \\ Molecule.Bond.fetch!("jwt")) do
    Molecule.JWT.sign(%{"id" => device_id, "userId" => user_id, "deviceId" => device_id}, keys)
  end

  def verify(token, keys \\ Molecule.JWT.provider!()) do
    with {:ok, claims} <- verify_claims(token, keys),
         do: {:ok, claims["userId"], claims["deviceId"], claims["iat"]}
  end

  def verify_claims(token, keys) do
    now = System.system_time(:second)

    with {:ok, %{"userId" => uid, "deviceId" => did, "exp" => exp, "iat" => iat} = claims} <-
           Molecule.JWT.verify(token, keys),
         true <-
           is_binary(uid) and is_binary(did) and is_integer(exp) and is_integer(iat) and
             iat <= now and exp > now do
      {:ok, claims}
    else
      _ -> :error
    end
  end
end
