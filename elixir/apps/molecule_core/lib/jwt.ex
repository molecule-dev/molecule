defmodule Molecule.JWT do
  @moduledoc "Session signature dispatch with explicit algorithm and expiration requirements."
  @callback sign(term(), map()) :: String.t()
  @callback verify(term(), String.t()) :: {:ok, map()} | :error
  @callback decode(String.t()) :: map() | nil

  @callback sign!(map(), map(), JOSE.JWK.t()) :: String.t()
  @callback verify!(String.t(), map(), JOSE.JWK.t()) :: map()
  @callback decode(String.t(), map()) :: term()
  @optional_callbacks sign!: 3, verify!: 3, decode: 2
  alias Molecule.JWT.JsonWebToken
  def expect, do: Molecule.Bond.expect("jwt")

  def defaults(env \\ System.get_env()) do
    algorithm = env["JWT_ALGORITHM"]
    alg = if algorithm in JsonWebToken.algorithms(), do: algorithm, else: "RS256"

    %{
      algorithm: alg,
      expiresIn: seconds(env["JWT_EXPIRES_TIME"], 604_800),
      refreshTime: seconds(env["JWT_REFRESH_TIME"], 3600)
    }
  end

  defp seconds(v, default) do
    case Float.parse(String.trim(v || "")) do
      {x, ""} when x != 0 -> if x == trunc(x), do: trunc(x), else: x
      _ -> default
    end
  end

  defp conventional do
    case provider!() do
      {mod, {alg, private, public}} -> {mod, alg, private, public}
      {alg, private, public} -> {JsonWebToken, alg, private, public}
      _ -> raise ArgumentError, "The selected JWT provider does not support signing options."
    end
  end

  def sign!(payload, options \\ %{}, private_key \\ nil) do
    {mod, alg, private, _} = conventional()
    opts = Map.new(options, fn {k, v} -> {to_string(k), v} end)

    mod.sign!(
      payload,
      Map.merge(%{"algorithm" => alg, "expiresIn" => Molecule.Session.lifetime()}, opts),
      private_key || private
    )
  end

  def verify!(token, options \\ %{}, public_key \\ nil) do
    {mod, alg, _, public} = conventional()
    opts = Map.new(options, fn {k, v} -> {to_string(k), v} end)
    mod.verify!(token, Map.put_new(opts, "algorithms", [alg]), public_key || public)
  end

  def decode(token, options) do
    {mod, _, _, _} = conventional()
    mod.decode(token, options)
  end

  def set_provider(module, opts), do: Molecule.Bond.bond("jwt", {module, opts})
  def provider!, do: Molecule.Bond.fetch!("jwt")
  def has_provider?, do: Molecule.Bond.bonded?("jwt")
  def sign(payload, keys \\ provider!())
  def sign(payload, {mod, config}), do: mod.sign(config, payload)
  def sign(payload, {alg, key, _}), do: issue(payload, alg, key, Molecule.Session.lifetime())

  def issue(payload, alg, key, seconds) do
    now = System.system_time(:second)
    claims = Map.merge(payload, %{"iat" => now, "exp" => now + seconds})
    {_, token} = JOSE.JWT.sign(key, %{"alg" => alg, "typ" => "JWT"}, claims) |> JOSE.JWS.compact()
    token
  end

  def verify(token, keys \\ provider!())
  def verify(token, {mod, config}), do: mod.verify(config, token)

  def verify(token, {alg, _, key}) do
    now = System.system_time(:second)

    with true <- is_binary(token) and byte_size(token) <= 8192,
         {true, %JOSE.JWT{fields: %{"iat" => iat, "exp" => exp} = claims}, _} <-
           JOSE.JWT.verify_strict(key, [alg], token),
         true <- is_number(iat) and is_number(exp) and exp > now,
         true <-
           not Map.has_key?(claims, "nbf") or (is_number(claims["nbf"]) and claims["nbf"] <= now) do
      {:ok, claims}
    else
      _ -> :error
    end
  rescue
    _ -> :error
  end

  @doc "Inspect an unverified payload. Use verify/2 for authorization."
  def decode(token) do
    with [_, body, _] <- String.split(token, "."),
         {:ok, bytes} <- Base.url_decode64(body, padding: false),
         {:ok, claims} when is_map(claims) <- Jason.decode(bytes) do
      claims
    else
      _ -> nil
    end
  end
end

defmodule Molecule.JWT.WebCrypto do
  @moduledoc "HS256 session contract compatible with the Web Crypto provider."
  @behaviour Molecule.JWT
  def new(secret, ttl \\ 604_800) do
    unless is_binary(secret) and byte_size(secret) >= 32,
      do: raise(ArgumentError, "JWT signing requires a secret of at least 32 bytes.")

    unless is_integer(ttl) and ttl in 1..9_007_199_254_740_991,
      do: raise(ArgumentError, "JWT lifetime must be a positive integer in seconds.")

    {JOSE.JWK.from_oct(secret), ttl}
  end

  @impl true
  def sign({key, ttl}, payload), do: Molecule.JWT.issue(payload, "HS256", key, ttl)
  @impl true
  def verify({key, _}, token) do
    with {:ok, claims} <- Molecule.JWT.verify(token, {"HS256", nil, key}),
         %JOSE.JWS{fields: %{"typ" => typ}} when is_binary(typ) <- JOSE.JWT.peek_protected(token),
         true <- String.downcase(typ) in ["jwt", "application/jwt"] do
      {:ok, claims}
    else
      _ -> :error
    end
  end

  @impl true
  defdelegate decode(token), to: Molecule.JWT
end
