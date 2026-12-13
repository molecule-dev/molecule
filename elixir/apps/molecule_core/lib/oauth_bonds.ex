defmodule Molecule.OAuth.Crypto do
  @moduledoc false

  def base64url_encode(bin), do: Base.url_encode64(bin, padding: false)

  def base64url_decode(str) when is_binary(str) do
    if Regex.match?(~r/^[A-Za-z0-9_-]+$/, str) do
      Base.url_decode64(str, padding: false)
    else
      :error
    end
  end

  def base64url_decode(_), do: :error

  def decode_ec_private_key(pem) when is_binary(pem) do
    normalized = String.replace(pem, "\\n", "\n")

    case :public_key.pem_decode(normalized) do
      [entry | _] -> {:ok, :public_key.pem_entry_decode(entry)}
      _ -> :error
    end
  rescue
    _ -> :error
  end

  def sign_es256_jwt(header, claims, pem) do
    with {:ok, key} <- decode_ec_private_key(pem) do
      h = base64url_encode(Jason.encode!(header))
      p = base64url_encode(Jason.encode!(claims))
      signing_input = h <> "." <> p
      der_sig = :public_key.sign(signing_input, :sha256, key)
      raw_sig = der_to_p1363_p256(der_sig)
      {:ok, signing_input <> "." <> base64url_encode(raw_sig)}
    end
  rescue
    _ -> :error
  end

  def der_to_p1363_p256(der) do
    {:"ECDSA-Sig-Value", r, s} = :public_key.der_decode(:"ECDSA-Sig-Value", der)
    pad32(:binary.encode_unsigned(r)) <> pad32(:binary.encode_unsigned(s))
  end

  def p1363_to_der_p256(<<r::binary-size(32), s::binary-size(32)>>) do
    :public_key.der_encode(
      :"ECDSA-Sig-Value",
      {:"ECDSA-Sig-Value", :binary.decode_unsigned(r), :binary.decode_unsigned(s)}
    )
  end

  defp pad32(bin) when byte_size(bin) == 32, do: bin
  defp pad32(bin) when byte_size(bin) < 32, do: :binary.copy(<<0>>, 32 - byte_size(bin)) <> bin
  defp pad32(bin), do: binary_part(bin, byte_size(bin) - 32, 32)

  def jwk_to_rsa_public_key(%{"kty" => "RSA", "n" => n_b64, "e" => e_b64}) do
    with {:ok, n_bin} <- base64url_decode(n_b64),
         {:ok, e_bin} <- base64url_decode(e_b64) do
      {:ok, {:RSAPublicKey, :binary.decode_unsigned(n_bin), :binary.decode_unsigned(e_bin)}}
    end
  end

  def jwk_to_rsa_public_key(_), do: :error

  def verify_rs256_signature(signing_input, sig_bytes, rsa_pub_key) do
    :public_key.verify(signing_input, :sha256, sig_bytes, rsa_pub_key)
  rescue
    _ -> false
  end

  def sanitize(msg, secrets) do
    values =
      secrets
      |> Enum.filter(&(is_binary(&1) and &1 != ""))
      |> Enum.flat_map(fn v -> [v, URI.encode_www_form(v)] end)
      |> Enum.uniq()
      |> Enum.sort_by(&byte_size/1, :desc)

    Enum.reduce(values, msg, &String.replace(&2, &1, "[REDACTED]"))
  end
end

defmodule Molecule.OAuth.Apple do
  @moduledoc "Sign in with Apple OAuth provider (ES256 client secret + RS256 JWKS ID-token verification)."
  @behaviour Molecule.OAuth
  alias Molecule.OAuth.Crypto

  @authorization_url "https://appleid.apple.com/auth/authorize"
  @token_url "https://appleid.apple.com/auth/token"
  @jwks_url "https://appleid.apple.com/auth/keys"
  @issuer "https://appleid.apple.com"
  @default_scope "name email"
  @max_lifetime_seconds 15_777_000
  @default_lifetime_seconds 300
  @jwks_cache_ttl_ms 3_600_000
  @jwks_cooldown_ms 30_000
  @jwks_table :molecule_apple_jwks_cache

  defmodule SigningKeyRequestError do
    defexception message: "Signing key request failed"
  end

  @impl true
  def server_name, do: "apple"
  def authorization_url, do: @authorization_url
  def token_url, do: @token_url
  def jwks_url, do: @jwks_url
  def issuer, do: @issuer
  def default_scope, do: @default_scope
  def max_lifetime_seconds, do: @max_lifetime_seconds
  def default_lifetime_seconds, do: @default_lifetime_seconds

  def reset_jwks_cache do
    if :ets.whereis(@jwks_table) != :undefined, do: :ets.delete_all_objects(@jwks_table)
    :ok
  end

  defp ensure_jwks_table do
    if :ets.whereis(@jwks_table) == :undefined do
      try do
        :ets.new(@jwks_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  defp env(opts, opt_key, env_key) do
    case opts[opt_key] || System.get_env(env_key) do
      s when is_binary(s) and s != "" -> s
      _ -> nil
    end
  end

  defp require_env!(opts, opt_key, env_key) do
    env(opts, opt_key, env_key) || raise(RuntimeError, "#{env_key} is not configured.")
  end

  def get_authorization_url(opts \\ [], params) do
    client_id = require_env!(opts, :client_id, "OAUTH_APPLE_CLIENT_ID")
    state = params[:state] || params["state"]
    redirect_uri = params[:redirectUri] || params["redirectUri"]
    scope = params[:scope] || params["scope"] || @default_scope
    nonce = params[:nonce] || params["nonce"]
    response_mode = params[:responseMode] || params["responseMode"]

    unless is_binary(state) and String.trim(state) != "" do
      raise ArgumentError, "getAuthorizationUrl requires a non-empty 'state'."
    end

    unless is_binary(redirect_uri) and String.trim(redirect_uri) != "" do
      raise ArgumentError, "getAuthorizationUrl requires a non-empty 'redirectUri'."
    end

    mode =
      response_mode ||
        if(Regex.match?(~r/\b(name|email)\b/, scope), do: "form_post", else: "query")

    query_pairs =
      [
        {"client_id", client_id},
        {"redirect_uri", redirect_uri},
        {"response_type", "code id_token"},
        {"response_mode", mode},
        {"scope", scope},
        {"state", state}
      ]
      |> then(fn q ->
        if is_binary(nonce) and nonce != "", do: q ++ [{"nonce", nonce}], else: q
      end)

    (opts[:authorization_url] || @authorization_url) <> "?" <> URI.encode_query(query_pairs)
  end

  @impl true
  def get_authorize_url(opts \\ [], params) do
    case env(opts, :client_id, "OAUTH_APPLE_CLIENT_ID") do
      nil ->
        nil

      client_id ->
        state = params[:state] || params["state"]

        unless is_binary(state) and String.trim(state) != "" do
          raise ArgumentError, "OAuth state is required"
        end

        redirect_uri =
          params[:redirectUri] || params["redirectUri"] || env(opts, :app_origin, "APP_ORIGIN")

        query_pairs =
          [
            {"client_id", client_id},
            {"redirect_uri", redirect_uri},
            {"response_type", "code"},
            {"response_mode", "form_post"},
            {"scope", @default_scope},
            {"state", state}
          ]
          |> Enum.reject(fn {_, v} -> v in [nil, ""] end)

        (opts[:authorization_url] || @authorization_url) <> "?" <> URI.encode_query(query_pairs)
    end
  end

  def create_apple_client_secret(params) do
    team_id = params[:teamId] || params["teamId"]
    client_id = params[:clientId] || params["clientId"]
    key_id = params[:keyId] || params["keyId"]
    private_key = params[:privateKey] || params["privateKey"]
    lifetime = params[:lifetimeSeconds] || params["lifetimeSeconds"] || @default_lifetime_seconds
    now_sec = params[:nowSeconds] || System.system_time(:second)

    if Enum.any?([team_id, client_id, key_id, private_key], &(not is_binary(&1) or &1 == "")) do
      raise ArgumentError, "Apple client secret requires teamId, clientId, keyId, and privateKey."
    end

    unless is_integer(lifetime) and lifetime > 0 and lifetime <= @max_lifetime_seconds do
      raise ArgumentError,
            "Apple client secret lifetimeSeconds must be > 0 and <= #{@max_lifetime_seconds}."
    end

    header = %{"alg" => "ES256", "kid" => key_id}

    claims = %{
      "iss" => team_id,
      "iat" => now_sec,
      "exp" => now_sec + lifetime,
      "aud" => @issuer,
      "sub" => client_id
    }

    case Crypto.sign_es256_jwt(header, claims, private_key) do
      {:ok, jwt} -> jwt
      :error -> raise RuntimeError, "Failed to sign Apple client-secret JWT."
    end
  end

  defp current_client_secret(opts) do
    create_apple_client_secret(%{
      teamId: require_env!(opts, :team_id, "OAUTH_APPLE_TEAM_ID"),
      clientId: require_env!(opts, :client_id, "OAUTH_APPLE_CLIENT_ID"),
      keyId: require_env!(opts, :key_id, "OAUTH_APPLE_KEY_ID"),
      privateKey: require_env!(opts, :private_key, "OAUTH_APPLE_PRIVATE_KEY"),
      nowSeconds: opts[:now_seconds] || System.system_time(:second)
    })
  end

  def exchange_code_for_tokens(opts \\ [], code, redirect_uri \\ nil) do
    client_id = require_env!(opts, :client_id, "OAUTH_APPLE_CLIENT_ID")
    client_secret = current_client_secret(opts)
    cb = redirect_uri || env(opts, :app_origin, "APP_ORIGIN") || ""

    form_body = [
      client_id: client_id,
      client_secret: client_secret,
      code: code,
      grant_type: "authorization_code",
      redirect_uri: cb
    ]

    data = token_post(opts, "exchangeCodeForTokens", form_body, [client_secret, code])

    if data["access_token"] in [nil, ""] or data["id_token"] in [nil, ""] do
      raise RuntimeError, "Apple token response is missing credentials"
    end

    data
  end

  def refresh_access_token(opts \\ [], refresh_token) do
    client_id = require_env!(opts, :client_id, "OAUTH_APPLE_CLIENT_ID")
    client_secret = current_client_secret(opts)

    form_body = [
      client_id: client_id,
      client_secret: client_secret,
      grant_type: "refresh_token",
      refresh_token: refresh_token
    ]

    data = token_post(opts, "refreshAccessToken", form_body, [client_secret, refresh_token])

    if data["access_token"] in [nil, ""] do
      raise RuntimeError, "Apple token response is missing credentials"
    end

    data
  end

  defp token_post(opts, op, form_body, secrets) do
    req_opts =
      [
        method: :post,
        url: opts[:token_url] || @token_url,
        headers: [{"accept", "application/json"}],
        form: form_body,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        body

      {:ok, %{status: status, body: body}} ->
        Molecule.Analytics.track_bond_failure(%{
          bond: "oauth-apple",
          operation: op,
          error: %{name: "OAuthHttp#{status}"}
        })

        err_code = if is_map(body), do: body["error"]

        msg =
          Crypto.sanitize("Apple token request failed (#{status}): #{inspect(err_code)}", secrets)

        raise Molecule.OAuth.Exchange.Error, message: msg, status: status

      {:error, reason} ->
        Molecule.Analytics.track_bond_failure(%{
          bond: "oauth-apple",
          operation: op,
          error: %{name: "OAuthTransportError"}
        })

        raise Molecule.OAuth.Exchange.Error,
          message: Crypto.sanitize("Apple token request failed: #{inspect(reason)}", secrets)
    end
  end

  def get_apple_jwks(opts \\ [], refresh_on_miss \\ false) do
    ensure_jwks_table()
    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    url = opts[:jwks_url] || @jwks_url

    cached =
      case :ets.lookup(@jwks_table, url) do
        [{^url, keys, fetched_at}] -> {keys, fetched_at}
        _ -> nil
      end

    use_cache =
      case cached do
        {_keys, fetched_at} when not refresh_on_miss -> now_ms - fetched_at < @jwks_cache_ttl_ms
        {_keys, fetched_at} when refresh_on_miss -> now_ms - fetched_at < @jwks_cooldown_ms
        nil -> false
      end

    if use_cache do
      elem(cached, 0)
    else
      req_opts =
        [
          method: :get,
          url: url,
          headers: [{"accept", "application/json"}],
          retry: false,
          redirect: false,
          receive_timeout: opts[:timeout_ms] || 15_000
        ]
        |> Keyword.merge(Keyword.take(opts, [:plug]))
        |> Molecule.Services.connection()

      case Req.request(req_opts) do
        {:ok, %{status: status, body: %{"keys" => keys}}}
        when status in 200..299 and is_list(keys) ->
          :ets.insert(@jwks_table, {url, keys, now_ms})
          keys

        _ ->
          raise SigningKeyRequestError
      end
    end
  end

  def verify_id_token(opts \\ [], id_token) do
    unless is_binary(id_token) and String.trim(id_token) != "" do
      raise ArgumentError, "verifyIdToken requires a non-empty idToken."
    end

    client_id = require_env!(opts, :client_id, "OAUTH_APPLE_CLIENT_ID")
    now_sec = opts[:now_seconds] || System.system_time(:second)

    {h_b64, p_b64, s_b64} =
      case String.split(id_token, ".") do
        [h, p, s] -> {h, p, s}
        _ -> raise RuntimeError, "Invalid Apple ID token: unable to decode header."
      end

    header =
      with {:ok, raw} <- Crypto.base64url_decode(h_b64),
           {:ok, map} when is_map(map) <- Jason.decode(raw) do
        map
      else
        _ -> raise RuntimeError, "Invalid Apple ID token: unable to decode header."
      end

    kid = header["kid"]

    unless is_binary(kid) and kid != "" do
      raise RuntimeError, "Invalid Apple ID token: missing 'kid' header."
    end

    alg = header["alg"]

    if alg != "RS256" do
      raise RuntimeError, "Invalid Apple ID token: unexpected alg '#{alg}'."
    end

    jwk =
      case Enum.find(get_apple_jwks(opts, false), &(&1["kid"] == kid)) do
        nil -> Enum.find(get_apple_jwks(opts, true), &(&1["kid"] == kid))
        found -> found
      end

    unless jwk do
      raise RuntimeError, "Apple JWKS does not contain a key for kid in the token."
    end

    unless jwk["kty"] == "RSA" and jwk["alg"] in [nil, "RS256"] and jwk["use"] in [nil, "sig"] do
      raise RuntimeError, "Invalid Apple signing key"
    end

    rsa_pub =
      case Crypto.jwk_to_rsa_public_key(jwk) do
        {:ok, key} -> key
        :error -> raise RuntimeError, "Invalid Apple signing key"
      end

    sig_bytes =
      case Crypto.base64url_decode(s_b64) do
        {:ok, b} when byte_size(b) > 0 -> b
        _ -> raise RuntimeError, "Invalid Apple ID token: invalid signature."
      end

    unless Crypto.verify_rs256_signature(h_b64 <> "." <> p_b64, sig_bytes, rsa_pub) do
      raise RuntimeError, "Invalid Apple ID token: signature verification failed."
    end

    claims =
      with {:ok, raw} <- Crypto.base64url_decode(p_b64),
           {:ok, map} when is_map(map) <- Jason.decode(raw) do
        map
      else
        _ -> raise RuntimeError, "Invalid Apple ID token: unable to decode payload."
      end

    sub = claims["sub"]
    exp = claims["exp"]
    iat = claims["iat"]

    unless is_binary(sub) and String.trim(sub) != "" do
      raise RuntimeError, "Invalid Apple ID token: payload missing 'sub'."
    end

    unless is_number(exp) and is_number(iat) do
      raise RuntimeError, "Invalid Apple ID token: missing expiration or issuance time"
    end

    if claims["iss"] != @issuer do
      raise RuntimeError, "Invalid Apple ID token: issuer mismatch."
    end

    aud = claims["aud"]

    aud_ok? =
      cond do
        is_binary(aud) -> aud == client_id
        is_list(aud) -> client_id in aud
        true -> false
      end

    unless aud_ok? do
      raise RuntimeError, "Invalid Apple ID token: audience mismatch."
    end

    if exp <= now_sec do
      raise RuntimeError, "Invalid Apple ID token: token expired."
    end

    claims
  end

  @impl true
  def verify(opts \\ [], code, _code_verifier \\ nil, redirect_uri \\ nil) do
    tokens = exchange_code_for_tokens(opts, code, redirect_uri)
    claims = verify_id_token(opts, tokens["id_token"])
    sub = claims["sub"]
    email = claims["email"]

    email_verified =
      is_binary(email) and email != "" and
        (claims["email_verified"] == true or claims["email_verified"] == "true")

    base = %{
      username: "#{email || sub}@apple",
      emailVerified: email_verified,
      oauthServer: "apple",
      oauthId: sub,
      oauthData: claims
    }

    if is_binary(email) and email != "", do: Map.put(base, :email, email), else: base
  rescue
    e in Molecule.OAuth.Exchange.Error ->
      if e.status == 400 and String.contains?(e.message, "invalid_grant") do
        nil
      else
        reraise e, __STACKTRACE__
      end
  end
end

defmodule Molecule.OAuth.Microsoft do
  @moduledoc "Microsoft Entra ID / Microsoft Graph OAuth provider with tenant-pinned RS256 ID-token verification."
  @behaviour Molecule.OAuth
  alias Molecule.OAuth.Crypto

  @default_scope "openid email profile User.Read"
  @graph_me_url "https://graph.microsoft.com/v1.0/me"
  @multi_tenant_authorities ["common", "organizations", "consumers"]
  @personal_tenant "9188040d-6c67-4c5b-b112-36a304b66dad"
  @guid_regex ~r/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  @jwks_table :molecule_microsoft_jwks_cache
  @jwks_cache_ttl_ms 3_600_000
  @jwks_cooldown_ms 30_000
  @max_cached_tenants 256

  defmodule CodeRejectedError do
    defexception [:message]
  end

  @impl true
  def server_name, do: "microsoft"
  def default_scope, do: @default_scope
  def graph_me_url, do: @graph_me_url

  def clear_jwks_cache do
    if :ets.whereis(@jwks_table) != :undefined, do: :ets.delete_all_objects(@jwks_table)
    :ok
  end

  defp ensure_jwks_table do
    if :ets.whereis(@jwks_table) == :undefined do
      try do
        :ets.new(@jwks_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  def resolve_config(opts \\ []) do
    tenant_id = opts[:tenant_id] || System.get_env("OAUTH_MICROSOFT_TENANT_ID") || "common"
    enc_tenant = URI.encode_www_form(tenant_id)

    %{
      client_id: opts[:client_id] || System.get_env("OAUTH_MICROSOFT_CLIENT_ID"),
      client_secret: opts[:client_secret] || System.get_env("OAUTH_MICROSOFT_CLIENT_SECRET"),
      tenant_id: tenant_id,
      app_origin: opts[:app_origin] || System.get_env("APP_ORIGIN"),
      authorize_url:
        opts[:authorize_url] ||
          "https://login.microsoftonline.com/#{enc_tenant}/oauth2/v2.0/authorize",
      token_url:
        opts[:token_url] || "https://login.microsoftonline.com/#{enc_tenant}/oauth2/v2.0/token",
      jwks_url: opts[:jwks_url] || jwks_url_for(tenant_id),
      graph_me_url: opts[:graph_me_url] || @graph_me_url
    }
  end

  def jwks_url_for(tenant_id) do
    "https://login.microsoftonline.com/#{URI.encode_www_form(tenant_id)}/discovery/v2.0/keys"
  end

  def get_authorization_url(opts \\ [], params) do
    cfg = resolve_config(opts)
    state = params[:state] || params["state"]
    redirect_uri = params[:redirectUri] || params["redirectUri"] || cfg.app_origin
    scope = params[:scope] || params["scope"] || @default_scope

    unless is_binary(state) and String.trim(state) != "" do
      raise ArgumentError, "OAuth state is required"
    end

    query =
      [
        {"client_id", cfg.client_id},
        {"response_type", "code"},
        {"redirect_uri", redirect_uri},
        {"response_mode", "query"},
        {"scope", scope},
        {"state", state}
      ]
      |> Enum.reject(fn {_, v} -> v in [nil, ""] end)

    cfg.authorize_url <> "?" <> URI.encode_query(query)
  end

  @impl true
  def get_authorize_url(opts \\ [], params) do
    cfg = resolve_config(opts)

    if cfg.client_id in [nil, ""] do
      nil
    else
      state = params[:state] || params["state"]

      unless is_binary(state) and String.trim(state) != "" do
        raise ArgumentError, "OAuth state is required"
      end

      redirect_uri = params[:redirectUri] || params["redirectUri"] || cfg.app_origin
      code_challenge = params[:codeChallenge] || params["codeChallenge"]
      code_method = params[:codeChallengeMethod] || params["codeChallengeMethod"] || "S256"

      query =
        [
          {"client_id", cfg.client_id},
          {"response_type", "code"},
          {"redirect_uri", redirect_uri},
          {"response_mode", "query"},
          {"scope", @default_scope},
          {"state", state}
        ]
        |> then(fn q ->
          if is_binary(code_challenge) and code_challenge != "",
            do: q ++ [{"code_challenge", code_challenge}, {"code_challenge_method", code_method}],
            else: q
        end)
        |> Enum.reject(fn {_, v} -> v in [nil, ""] end)

      cfg.authorize_url <> "?" <> URI.encode_query(query)
    end
  end

  def exchange_code_for_tokens(opts \\ [], code, redirect_uri, code_verifier \\ nil) do
    cfg = resolve_config(opts)

    form =
      [
        client_id: cfg.client_id,
        client_secret: cfg.client_secret,
        code: code,
        grant_type: "authorization_code",
        redirect_uri: redirect_uri || cfg.app_origin || ""
      ]
      |> then(fn f ->
        if is_binary(code_verifier) and code_verifier != "",
          do: Keyword.put(f, :code_verifier, code_verifier),
          else: f
      end)

    req_opts =
      [
        method: :post,
        url: cfg.token_url,
        headers: [{"accept", "application/json"}],
        form: form,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        token = body["access_token"]

        unless is_binary(token) and Regex.match?(~r/\A[\x21-\x7e]+\z/, token) do
          raise RuntimeError, "Microsoft OAuth token response missing access_token"
        end

        body

      {:ok, %{status: 400, body: %{"error" => "invalid_grant"}}} ->
        raise CodeRejectedError, message: "Microsoft OAuth authorization code rejected"

      {:ok, %{status: status}} ->
        raise RuntimeError,
              Crypto.sanitize("Microsoft OAuth token exchange failed (#{status})", [
                cfg.client_secret,
                code
              ])

      {:error, reason} ->
        raise RuntimeError,
              Crypto.sanitize("Microsoft OAuth token exchange failed: #{inspect(reason)}", [
                cfg.client_secret,
                code
              ])
    end
  end

  def refresh_access_token(opts \\ [], refresh_token) do
    cfg = resolve_config(opts)

    req_opts =
      [
        method: :post,
        url: cfg.token_url,
        headers: [{"accept", "application/json"}],
        form: [
          client_id: cfg.client_id,
          client_secret: cfg.client_secret,
          grant_type: "refresh_token",
          refresh_token: refresh_token
        ],
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        token = body["access_token"]

        unless is_binary(token) and Regex.match?(~r/\A[\x21-\x7e]+\z/, token) do
          raise RuntimeError, "Microsoft OAuth token response missing access_token"
        end

        body

      {:ok, %{status: status}} ->
        raise RuntimeError,
              Crypto.sanitize("Microsoft OAuth token refresh failed (#{status})", [
                cfg.client_secret,
                refresh_token
              ])

      {:error, reason} ->
        raise RuntimeError,
              Crypto.sanitize("Microsoft OAuth token refresh failed: #{inspect(reason)}", [
                cfg.client_secret,
                refresh_token
              ])
    end
  end

  def get_user_info(opts \\ [], access_token) do
    unless is_binary(access_token) and Regex.match?(~r/\A[\x21-\x7e]+\z/, access_token) do
      raise ArgumentError, "Microsoft Graph access token has an invalid format"
    end

    cfg = resolve_config(opts)

    req_opts =
      [
        method: :get,
        url: cfg.graph_me_url,
        headers: [{"authorization", "Bearer " <> access_token}, {"accept", "application/json"}],
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        id = body["id"]

        unless is_binary(id) and String.trim(id) != "" do
          raise RuntimeError, "Microsoft profile has no valid user ID"
        end

        email = body["mail"] || body["userPrincipalName"]

        name =
          body["displayName"] ||
            [body["givenName"], body["surname"]]
            |> Enum.filter(&(is_binary(&1) and &1 != ""))
            |> Enum.join(" ")
            |> String.trim()
            |> then(fn s -> if s == "", do: nil, else: s end)

        %{
          id: id,
          email: email,
          name: name,
          picture: nil,
          raw: body
        }

      {:ok, %{status: status}} ->
        raise RuntimeError, "Microsoft Graph user info request failed (#{status})"

      {:error, reason} ->
        raise RuntimeError, "Microsoft Graph user info request failed: #{inspect(reason)}"
    end
  end

  def allowed_issuers(tenant_id, tid) do
    lower_tenant = String.downcase(tenant_id || "")

    dir =
      cond do
        lower_tenant in @multi_tenant_authorities ->
          unless is_binary(tid) and Regex.match?(@guid_regex, tid) do
            raise RuntimeError, "ID token issuer mismatch"
          end

          lower_tid = String.downcase(tid)

          cond do
            lower_tenant == "organizations" and lower_tid == @personal_tenant ->
              raise RuntimeError, "ID token issuer mismatch"

            lower_tenant == "consumers" and lower_tid != @personal_tenant ->
              raise RuntimeError, "ID token issuer mismatch"

            true ->
              tid
          end

        true ->
          tenant_id
      end

    [
      "https://login.microsoftonline.com/#{dir}/v2.0",
      "https://sts.windows.net/#{dir}/"
    ]
  end

  def get_jwks(opts \\ [], tenant_id, refresh_on_miss \\ false) do
    ensure_jwks_table()
    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    url = opts[:jwks_url] || jwks_url_for(tenant_id)

    cached =
      case :ets.lookup(@jwks_table, url) do
        [{^url, keys, fetched_at, _seq}] -> {keys, fetched_at}
        _ -> nil
      end

    use_cache =
      case cached do
        {_k, fetched_at} when not refresh_on_miss -> now_ms - fetched_at < @jwks_cache_ttl_ms
        {_k, fetched_at} when refresh_on_miss -> now_ms - fetched_at < @jwks_cooldown_ms
        nil -> false
      end

    if use_cache do
      elem(cached, 0)
    else
      req_opts =
        [
          method: :get,
          url: url,
          headers: [{"accept", "application/json"}],
          retry: false,
          redirect: false,
          receive_timeout: opts[:timeout_ms] || 15_000
        ]
        |> Keyword.merge(Keyword.take(opts, [:plug]))
        |> Molecule.Services.connection()

      case Req.request(req_opts) do
        {:ok, %{status: status, body: %{"keys" => keys}}}
        when status in 200..299 and is_list(keys) ->
          seq = System.unique_integer([:monotonic, :positive])
          :ets.insert(@jwks_table, {url, keys, now_ms, seq})

          if :ets.info(@jwks_table, :size) > @max_cached_tenants do
            @jwks_table
            |> :ets.tab2list()
            |> Enum.sort_by(&elem(&1, 3))
            |> Enum.take(:ets.info(@jwks_table, :size) - @max_cached_tenants)
            |> Enum.each(fn {k, _, _, _} -> :ets.delete(@jwks_table, k) end)
          end

          keys

        _ ->
          raise RuntimeError, "Failed to fetch Microsoft JWKS"
      end
    end
  end

  def verify_microsoft_id_token(opts \\ [], id_token, verify_opts) do
    tenant_id = verify_opts[:tenantId] || verify_opts["tenantId"] || "common"
    audience = verify_opts[:audience] || verify_opts["audience"]
    now_sec = opts[:now_seconds] || System.system_time(:second)

    {h_b64, p_b64, s_b64} =
      case String.split(id_token || "", ".") do
        [h, p, s] -> {h, p, s}
        _ -> raise RuntimeError, "Invalid ID token: expected three segments"
      end

    if h_b64 == "" or p_b64 == "" or s_b64 == "" do
      raise RuntimeError, "Invalid ID token: empty segment"
    end

    header =
      case Crypto.base64url_decode(h_b64) do
        {:ok, raw} -> Jason.decode!(raw)
        :error -> raise RuntimeError, "Invalid JWT segment"
      end

    alg = header["alg"]
    if alg != "RS256", do: raise(RuntimeError, "Unsupported alg: #{alg}")

    sig_bytes =
      case Crypto.base64url_decode(s_b64) do
        {:ok, b} when byte_size(b) > 0 -> b
        {:ok, <<>>} -> raise RuntimeError, "Invalid ID token: empty signature"
        :error -> raise RuntimeError, "Invalid JWT segment"
      end

    kid = header["kid"]
    unless is_binary(kid) and kid != "", do: raise(RuntimeError, "Invalid ID token: missing kid")

    jwk =
      case Enum.find(get_jwks(opts, tenant_id, false), &(&1["kid"] == kid)) do
        nil -> Enum.find(get_jwks(opts, tenant_id, true), &(&1["kid"] == kid))
        found -> found
      end

    unless jwk, do: raise(RuntimeError, "Unknown signing key")

    rsa_pub =
      case Crypto.jwk_to_rsa_public_key(jwk) do
        {:ok, key} -> key
        :error -> raise RuntimeError, "Unknown signing key"
      end

    unless Crypto.verify_rs256_signature(h_b64 <> "." <> p_b64, sig_bytes, rsa_pub) do
      raise RuntimeError, "ID token signature verification failed"
    end

    claims =
      case Crypto.base64url_decode(p_b64) do
        {:ok, raw} -> Jason.decode!(raw)
        :error -> raise RuntimeError, "Invalid JWT segment"
      end

    unless is_binary(claims["sub"]) and is_binary(claims["iss"]) and
             (is_binary(claims["aud"]) or is_list(claims["aud"])) and
             is_number(claims["exp"]) and is_number(claims["iat"]) do
      raise RuntimeError, "ID token missing required claims"
    end

    if claims["exp"] <= now_sec, do: raise(RuntimeError, "ID token expired")

    if Map.has_key?(claims, "nbf") do
      nbf = claims["nbf"]

      if not is_number(nbf) or nbf > now_sec do
        raise RuntimeError, "ID token not yet active or invalid nbf"
      end
    end

    aud = claims["aud"]

    aud_ok? =
      cond do
        is_binary(aud) -> aud == audience
        is_list(aud) -> audience in aud
        true -> false
      end

    unless aud_ok?, do: raise(RuntimeError, "ID token audience mismatch")

    tid = claims["tid"]
    multi? = String.downcase(tenant_id) in @multi_tenant_authorities

    if not multi? and tid != tenant_id do
      raise RuntimeError, "ID token tenant mismatch"
    end

    allowed = allowed_issuers(tenant_id, tid)
    unless claims["iss"] in allowed, do: raise(RuntimeError, "ID token issuer mismatch")

    if jwk["issuer"] != nil or multi? do
      key_issuer = jwk["issuer"]

      if not is_binary(key_issuer) or not is_binary(tid) do
        raise RuntimeError, "ID token signing key issuer mismatch"
      end

      expected_key_iss = String.replace(key_issuer, "{tenantid}", tid)

      if expected_key_iss != claims["iss"] do
        raise RuntimeError, "ID token signing key issuer mismatch"
      end
    end

    Map.merge(
      %{
        "sub" => claims["sub"],
        "iss" => claims["iss"],
        "aud" => claims["aud"],
        "exp" => claims["exp"],
        "iat" => claims["iat"],
        "claims" => claims
      },
      if(is_binary(tid), do: %{"tid" => tid}, else: %{})
    )
  end

  @impl true
  def verify(opts \\ [], code, code_verifier \\ nil, redirect_uri \\ nil) do
    tokens = exchange_code_for_tokens(opts, code, redirect_uri, code_verifier)
    profile = get_user_info(opts, tokens["access_token"])

    oauth_data =
      %{"id" => profile.id, "email" => profile.email, "name" => profile.name}
      |> Map.reject(fn {_, v} -> is_nil(v) end)

    base = %{
      username: "#{profile.email || profile.id}@microsoft",
      emailVerified: false,
      oauthServer: "microsoft",
      oauthId: profile.id,
      oauthData: oauth_data
    }

    base =
      if is_binary(profile.email) and profile.email != "",
        do: Map.put(base, :email, profile.email),
        else: base

    if is_binary(profile.name) and profile.name != "",
      do: Map.put(base, :name, profile.name),
      else: base
  rescue
    CodeRejectedError -> nil
  end
end

defmodule Molecule.OAuthClient.Generic do
  @moduledoc "Generic OAuth 2.0 client provider implementing authorization URLs, token exchange/refresh, resource requests, and revocation."
  @behaviour Molecule.OauthClient

  @default_timeout 10_000
  @default_user_agent "molecule-oauth-client/1.0"

  def create_provider(config \\ []) do
    timeout = Keyword.get(config, :timeout, @default_timeout)
    auth_method = Keyword.get(config, :client_auth_method, "body")

    unless is_number(timeout) and timeout > 0 do
      raise ArgumentError, "OAuth timeout must be positive and finite"
    end

    unless auth_method in ["body", "header"] do
      raise ArgumentError, "OAuth client authentication must use body or header"
    end

    Keyword.merge(
      [timeout: timeout, user_agent: @default_user_agent, client_auth_method: auth_method],
      config
    )
  end

  defp field(map, key) when is_map(map) do
    Map.get(map, key, Map.get(map, Atom.to_string(key)))
  end

  defp field(_, _), do: nil

  defp validate_oauth_url!(url) do
    unless is_binary(url) and url != "" do
      raise ArgumentError, "The configured OAuth URL is invalid."
    end

    uri = URI.parse(url)

    cond do
      uri.scheme == nil or uri.host in [nil, ""] ->
        raise ArgumentError, "The configured OAuth URL is invalid."

      uri.scheme not in ["http", "https"] or uri.userinfo != nil ->
        raise ArgumentError, "The configured OAuth URL must use HTTP or HTTPS without user info."

      true ->
        uri
    end
  end

  @impl true
  def get_authorization_url(_opts, cfg, options \\ %{}) do
    uri = validate_oauth_url!(field(cfg, :authorizationUrl))
    options = options || %{}
    existing = URI.query_decoder(uri.query || "") |> Enum.to_list()
    delim = field(cfg, :scopeDelimiter) || " "

    scopes =
      case field(options, :scopes) || field(cfg, :scopes) do
        list when is_list(list) and list != [] -> Enum.join(list, delim)
        s when is_binary(s) and s != "" -> s
        _ -> nil
      end

    extra =
      case field(options, :additionalParams) do
        m when is_map(m) -> Enum.map(m, fn {k, v} -> {to_string(k), to_string(v)} end)
        _ -> []
      end

    challenge = field(options, :codeChallenge)

    params =
      [
        {"client_id", field(cfg, :clientId)},
        {"redirect_uri", field(cfg, :redirectUri)},
        {"response_type", "code"},
        {"scope", scopes},
        {"state", field(options, :state)}
      ]
      |> then(fn p ->
        if is_binary(challenge) and challenge != "",
          do:
            p ++
              [
                {"code_challenge", challenge},
                {"code_challenge_method", field(options, :codeChallengeMethod) || "S256"}
              ],
          else: p
      end)
      |> Kernel.++(extra)
      |> Enum.reject(fn {_, v} -> v in [nil, ""] end)

    merged =
      Enum.reduce(params, existing, fn {k, v}, acc ->
        case Enum.find_index(acc, &(elem(&1, 0) == k)) do
          nil -> acc ++ [{k, v}]
          idx -> List.replace_at(acc, idx, {k, v})
        end
      end)

    URI.to_string(%{uri | query: URI.encode_query(merged), path: uri.path || "/"})
  end

  @impl true
  def get_token(opts, cfg, code, options \\ %{}) do
    opts = create_provider(opts)
    options = options || %{}
    url = field(cfg, :tokenUrl)
    validate_oauth_url!(url)

    extra =
      case field(options, :additionalParams) do
        m when is_map(m) -> Enum.map(m, fn {k, v} -> {to_string(k), to_string(v)} end)
        _ -> []
      end

    verifier = field(options, :codeVerifier)

    body_pairs =
      [
        {"grant_type", "authorization_code"},
        {"code", code},
        {"redirect_uri", field(cfg, :redirectUri)}
      ]
      |> maybe_body_auth(opts, cfg)
      |> then(fn p ->
        if is_binary(verifier) and verifier != "", do: p ++ [{"code_verifier", verifier}], else: p
      end)
      |> Kernel.++(extra)

    token_request(opts, cfg, url, "token exchange", body_pairs)
  end

  @impl true
  def refresh_token(opts, cfg, refresh_token_value) do
    opts = create_provider(opts)
    url = field(cfg, :tokenUrl)
    validate_oauth_url!(url)

    body_pairs =
      [
        {"grant_type", "refresh_token"},
        {"refresh_token", refresh_token_value}
      ]
      |> maybe_body_auth(opts, cfg)

    token_request(opts, cfg, url, "token refresh", body_pairs)
  end

  defp maybe_body_auth(pairs, opts, cfg) do
    if opts[:client_auth_method] == "body" do
      pairs ++
        [{"client_id", field(cfg, :clientId)}, {"client_secret", field(cfg, :clientSecret)}]
    else
      pairs
    end
  end

  defp auth_headers(opts, cfg) do
    base = [
      {"content-type", "application/x-www-form-urlencoded"},
      {"accept", "application/json"},
      {"user-agent", opts[:user_agent]}
    ]

    if opts[:client_auth_method] == "header" do
      cred = Base.encode64("#{field(cfg, :clientId)}:#{field(cfg, :clientSecret)}")
      [{"authorization", "Basic " <> cred} | base]
    else
      base
    end
  end

  defp token_request(opts, cfg, url, op, body_pairs) do
    encoded = body_pairs |> Enum.reject(fn {_, v} -> is_nil(v) end) |> URI.encode_query()

    req_opts =
      [
        method: :post,
        url: url,
        headers: auth_headers(opts, cfg),
        body: encoded,
        decode_body: false,
        retry: false,
        redirect: false,
        receive_timeout: ceil(opts[:timeout])
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: raw, headers: resp_headers}} when status in 200..299 ->
        parse_token_response(raw, resp_headers, opts)

      {:ok, %{status: status}} ->
        raise RuntimeError, "OAuth #{op} failed (#{status})."

      {:error, reason} ->
        err_type = if is_struct(reason), do: inspect(reason.__struct__), else: "Error"
        raise RuntimeError, "OAuth #{op} failed (#{err_type})."
    end
  end

  defp parse_token_response(raw, resp_headers, opts) do
    ct =
      case resp_headers["content-type"] do
        [v | _] -> String.downcase(v)
        v when is_binary(v) -> String.downcase(v)
        _ -> ""
      end

    data =
      if String.contains?(ct, "application/json") do
        case Jason.decode(raw) do
          {:ok, m} when is_map(m) -> m
          _ -> raise RuntimeError, "OAuth token response reported an error."
        end
      else
        URI.query_decoder(raw) |> Enum.into(%{})
      end

    if not is_map(data) or data["error"] not in [nil, ""] do
      raise RuntimeError, "OAuth token response reported an error."
    end

    access = data["access_token"]

    if not is_binary(access) or access == "" do
      raise RuntimeError, "OAuth token response is missing access_token."
    end

    {expires_in, expires_at} =
      case Map.fetch(data, "expires_in") do
        :error ->
          {nil, nil}

        {:ok, nil} ->
          {nil, nil}

        {:ok, raw_exp} ->
          num =
            cond do
              is_number(raw_exp) ->
                raw_exp

              is_binary(raw_exp) ->
                case Float.parse(String.trim(raw_exp)) do
                  {n, ""} -> n
                  _ -> :invalid
                end

              true ->
                :invalid
            end

          if num == :invalid or num < 0 do
            raise RuntimeError, "OAuth token response has invalid expiration."
          end

          int_or_num = if trunc(num) == num, do: trunc(num), else: num
          now_ms = opts[:now_ms] || System.system_time(:millisecond)

          exp_iso =
            DateTime.from_unix!(now_ms + trunc(num * 1000), :millisecond) |> DateTime.to_iso8601()

          {int_or_num, exp_iso}
      end

    %{
      "accessToken" => access,
      "tokenType" => data["token_type"] || "Bearer",
      "refreshToken" => data["refresh_token"],
      "expiresIn" => expires_in,
      "expiresAt" => expires_at,
      "scope" => data["scope"]
    }
    |> Map.reject(fn {_, v} -> is_nil(v) end)
  end

  @impl true
  def request(opts, tokens, url, options \\ %{}) do
    opts = create_provider(opts)
    options = options || %{}
    validate_oauth_url!(url)

    method =
      (field(options, :method) || "GET")
      |> to_string()
      |> String.downcase()
      |> String.to_existing_atom()

    token_type = field(tokens, :tokenType) || "Bearer"
    access_token = field(tokens, :accessToken)
    extra_headers = field(options, :headers) || %{}
    body = field(options, :body)

    base_headers =
      %{
        "authorization" => "#{token_type} #{access_token}",
        "user-agent" => opts[:user_agent]
      }
      |> Map.merge(
        Map.new(extra_headers, fn {k, v} -> {String.downcase(to_string(k)), to_string(v)} end)
      )

    {headers, encoded_body} =
      if body != nil do
        ct = field(options, :contentType) || "application/json"
        h = Map.put_new(base_headers, "content-type", ct)
        b = if is_binary(body), do: body, else: Jason.encode!(body)
        {h, b}
      else
        {base_headers, nil}
      end

    req_opts =
      [
        method: method,
        url: url,
        headers: Map.to_list(headers),
        decode_body: false,
        retry: false,
        redirect: false,
        receive_timeout: ceil(opts[:timeout])
      ]
      |> then(fn o ->
        if encoded_body != nil, do: Keyword.put(o, :body, encoded_body), else: o
      end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: raw, headers: resp_headers}} when status in 200..299 ->
        ct =
          case resp_headers["content-type"] do
            [v | _] -> String.downcase(v)
            v when is_binary(v) -> String.downcase(v)
            _ -> ""
          end

        if String.contains?(ct, "application/json") do
          case Jason.decode(raw) do
            {:ok, decoded} -> decoded
            {:error, _} -> raise RuntimeError, "OAuth resource request returned invalid JSON."
          end
        else
          raw
        end

      {:ok, %{status: status}} ->
        raise RuntimeError, "OAuth resource request failed (#{status})."

      {:error, reason} ->
        err_type = if is_struct(reason), do: inspect(reason.__struct__), else: "Error"
        raise RuntimeError, "OAuth resource request failed (#{err_type})."
    end
  end

  @impl true
  def revoke_token(opts, cfg, token) do
    opts = create_provider(opts)
    url = field(cfg, :revocationUrl)

    if url in [nil, ""] do
      raise RuntimeError, "Token revocation URL not configured for this provider."
    end

    validate_oauth_url!(url)
    body_pairs = [{"token", token}] |> maybe_body_auth(opts, cfg)
    encoded = body_pairs |> Enum.reject(fn {_, v} -> is_nil(v) end) |> URI.encode_query()

    req_opts =
      [
        method: :post,
        url: url,
        headers: auth_headers(opts, cfg),
        body: encoded,
        decode_body: false,
        retry: false,
        redirect: false,
        receive_timeout: ceil(opts[:timeout])
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status}} when status in 200..299 ->
        :ok

      {:ok, %{status: status}} ->
        raise RuntimeError, "OAuth token revocation failed (#{status})."

      {:error, reason} ->
        err_type = if is_struct(reason), do: inspect(reason.__struct__), else: "Error"
        raise RuntimeError, "OAuth token revocation failed (#{err_type})."
    end
  end
end
