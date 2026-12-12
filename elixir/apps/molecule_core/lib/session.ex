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

  def keys("RS256", private, public) when is_binary(private) and is_binary(public) do
    signing = JOSE.JWK.from_pem(String.replace(private, "\\n", "\n"))
    checking = JOSE.JWK.from_pem(String.replace(public, "\\n", "\n"))
    true = JOSE.JWK.to_public(signing) == checking
    {"RS256", signing, checking}
  end

  def lifetime, do: Application.get_env(:molecule_core, :lifetime, 604_800)

  def issue(user_id, device_id, keys \\ Molecule.Bond.fetch!("jwt")) do
    {algorithm, private, _} = keys
    now = System.system_time(:second)

    claims = %{
      "id" => device_id,
      "userId" => user_id,
      "deviceId" => device_id,
      "iat" => now,
      "exp" => now + lifetime()
    }

    {_, token} =
      JOSE.JWT.sign(private, %{"alg" => algorithm, "typ" => "JWT"}, claims) |> JOSE.JWS.compact()

    token
  end

  def verify(token, keys \\ Molecule.Bond.fetch!("jwt")) do
    {algorithm, _, public} = keys
    now = System.system_time(:second)

    with true <- is_binary(token) and byte_size(token) <= 8192,
         {true,
          %JOSE.JWT{fields: %{"userId" => uid, "deviceId" => did, "exp" => exp, "iat" => iat}},
          _} <- JOSE.JWT.verify_strict(public, [algorithm], token),
         true <-
           is_binary(uid) and is_binary(did) and is_integer(exp) and is_integer(iat) and
             iat <= now and exp > now do
      {:ok, uid, did, iat}
    else
      _ -> :error
    end
  rescue
    _ -> :error
  end
end

defmodule Molecule.Password do
  @callback hash(String.t()) :: String.t()
  @callback compare(String.t(), String.t()) :: boolean()
  def hash(password), do: Molecule.Bond.fetch!("password").hash(password)
  def compare(password, hash), do: Molecule.Bond.fetch!("password").compare(password, hash)
end

defmodule Molecule.Password.Bcrypt do
  @behaviour Molecule.Password
  @impl true
  def hash(password) when byte_size(password) <= 72 do
    cost =
      case Integer.parse(System.get_env("SALT_ROUNDS", "12")) do
        {n, ""} when n != 0 -> n |> max(10) |> min(16)
        _ -> 12
      end

    Bcrypt.hash_pwd_salt(password, log_rounds: cost)
  end

  def hash(_), do: raise(ArgumentError, "bcrypt passwords must be at most 72 UTF-8 bytes.")

  @impl true
  def compare(password, hash) when is_binary(password) and byte_size(password) <= 72,
    do: Bcrypt.verify_pass(password, hash)

  def compare(_, _), do: false
end
