defmodule Molecule.JWT.JsonWebToken do
  @moduledoc "Typed JOSE keys and jsonwebtoken claim options. Session verification adds its own requirements."
  @behaviour Molecule.JWT
  @algorithms ~w(RS256 RS384 RS512 HS256 HS384 HS512 ES256 ES384 ES512 PS256 PS384 PS512)
  @seconds %{
    "ms" => 0.001,
    "s" => 1,
    "m" => 60,
    "h" => 3600,
    "d" => 86400,
    "w" => 604_800,
    "y" => 31_557_600
  }
  def algorithms, do: @algorithms
  defp fail(msg), do: raise(ArgumentError, msg)
  defp input(map), do: Jason.decode!(Jason.encode!(map))
  defp valid?(s), do: is_binary(s) and String.trim(s) != ""
  defp duration(v, _) when is_number(v), do: v

  defp duration(v, key) do
    case is_binary(v) &&
           Regex.run(
             ~r/^(-?(?:\d+|\d*\.\d+)) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y|)$/i,
             v
           ) do
      [_, n, unit] ->
        {value, ""} = Float.parse(String.replace(n, ~r/^(-?)\./, "\\g{1}0."))
        unit = String.downcase(unit)

        suffix =
          if unit == "" or String.starts_with?(unit, ["ms", "millisecond"]),
            do: "ms",
            else: String.first(unit)

        value * Map.fetch!(@seconds, suffix)

      _ ->
        fail(
          ~s("#{key}" should be a number of seconds or string representing a timespan eg: "1d", "20h", 60)
        )
    end
  end

  defp check_key!(%JOSE.JWK{} = key, alg) do
    {_, jwk} = JOSE.JWK.to_map(key)

    case {jwk["kty"], alg} do
      {"oct", "HS" <> _} ->
        :ok

      {"RSA", <<prefix::binary-size(2), _::binary>>} when prefix in ["RS", "PS"] ->
        if byte_size(Base.url_decode64!(jwk["n"], padding: false)) < 256,
          do: fail("RSA signing requires at least 2048 bits.")

      {"EC", "ES" <> bits} ->
        unless jwk["crv"] == "P-" <> if(bits == "512", do: "521", else: bits),
          do: fail("invalid algorithm")

      _ ->
        fail("invalid algorithm")
    end
  end

  defp add_claim(p, opts, key, claim, timestamp) do
    if Map.has_key?(opts, key) do
      time = key in ["expiresIn", "notBefore"]

      if Map.has_key?(p, claim) do
        if time,
          do:
            fail(~s(Bad "options.#{key}" option the payload already has an "#{claim}" property.)),
          else:
            fail(~s(Bad "options.#{key}" option. The payload already has an "#{claim}" property.))
      end

      Map.put(
        p,
        claim,
        if(time, do: floor(timestamp + duration(opts[key], key)), else: opts[key])
      )
    else
      p
    end
  end

  @impl true
  def sign({alg, key, _}, payload),
    do: sign!(payload, %{algorithm: alg, expiresIn: Molecule.Session.lifetime()}, key)

  @impl true
  def sign!(payload, options, key) do
    if key in [nil, ""],
      do:
        fail(
          "JWT private key is required for signing: call sign() from @molecule/api-jwt, which passes JWT_PRIVATE_KEY, or pass the key as the third argument of getProvider().sign()."
        )

    opts = input(options)
    h = opts["header"] || %{}
    if Map.has_key?(h, "__proto__"), do: fail("Invalid JWT signing header.")
    alg = opts["algorithm"] || h["alg"] || "HS256"
    unless alg in @algorithms, do: fail("JWT signing requires a supported signature algorithm.")

    if Map.has_key?(h, "alg") and h["alg"] != alg,
      do: fail("JWT header algorithm must match the signing algorithm.")

    check_key!(key, alg)
    header = Map.merge(%{"typ" => "JWT", "alg" => alg}, h)
    header = if opts["keyid"], do: Map.put_new(header, "kid", opts["keyid"]), else: header
    p = input(payload)

    for k <- ~w(iat nbf exp),
        Map.has_key?(p, k) and not is_number(p[k]),
        do: fail(~s("#{k}" should be a number of seconds))

    now = if p["iat"] in [nil, 0], do: System.system_time(:second), else: p["iat"]

    claims =
      Enum.reduce(
        [
          {"expiresIn", "exp"},
          {"notBefore", "nbf"},
          {"audience", "aud"},
          {"issuer", "iss"},
          {"subject", "sub"},
          {"jwtid", "jti"}
        ],
        Map.put(p, "iat", now),
        fn {k, c}, acc -> add_claim(acc, opts, k, c, now) end
      )

    {_, token} = JOSE.JWT.sign(key, header, claims) |> JOSE.JWS.compact()
    token
  end

  @impl true
  def decode(token), do: decode(token, %{})

  @impl true
  def decode(token, options) do
    with true <- is_binary(token),
         [h, p, s] <- String.split(token, "."),
         true <- Regex.match?(~r/\A[A-Za-z0-9_-]*\z/, s),
         {:ok, bytes} <- Base.url_decode64(h, padding: false),
         {:ok, header} when is_map(header) <- Jason.decode(bytes),
         {:ok, body} <- Base.url_decode64(p, padding: false) do
      payload =
        case Jason.decode(body) do
          {:ok, obj} when is_map(obj) or is_list(obj) ->
            obj

          {:ok, value} ->
            if header["typ"] == "JWT" || input(options)["json"], do: value, else: body

          _ ->
            if header["typ"] != "JWT" && !input(options)["json"], do: body
        end

      if input(options)["complete"],
        do: %{header: header, payload: payload, signature: s},
        else: payload
    else
      _ -> nil
    end
  end

  @impl true
  def verify({alg, _, key}, token) do
    {:ok, verify!(token, %{algorithms: [alg]}, key)}
  rescue
    _ -> :error
  end

  defp validate(opts) do
    if Map.has_key?(opts, "__proto__"), do: fail("Invalid JWT verification options.")
    algorithms = Map.get(opts, "algorithms", @algorithms)

    unless is_list(algorithms) and algorithms != [] and
             Enum.all?(algorithms, &(&1 in @algorithms)),
           do: fail("JWT algorithms must be a non-empty array of supported signature algorithms.")

    for key <- ["issuer", "audience"], Map.has_key?(opts, key) do
      values = List.wrap(opts[key])

      unless values != [] and Enum.all?(values, &valid?/1),
        do: fail("JWT #{key} must be a non-empty string or array of non-empty strings.")
    end

    if Map.has_key?(opts, "subject") and !valid?(opts["subject"]),
      do: fail("JWT subject must be a non-empty string.")

    if Map.has_key?(opts, "maxAge") and !is_number(opts["maxAge"]) and !valid?(opts["maxAge"]),
      do: fail("JWT maxAge must be a finite number or a non-empty duration.")

    tolerance = Map.get(opts, "clockTolerance", 0)

    unless is_number(tolerance) and tolerance >= 0,
      do: fail("JWT clock tolerance must be a finite, non-negative number of seconds.")

    {algorithms, tolerance}
  end

  @impl true
  def verify!(token, options, key) do
    if key in [nil, ""],
      do:
        fail(
          "JWT public key is required for verification: call verify() from @molecule/api-jwt, which passes JWT_PUBLIC_KEY, or pass the key as the third argument of getProvider().verify()."
        )

    opts = input(options)
    {algorithms, tolerance} = validate(opts)
    if token in [nil, ""], do: fail("jwt must be provided")
    unless is_binary(token), do: fail("jwt must be a string")
    unless length(String.split(token, ".")) == 3, do: fail("jwt malformed")
    decoded = decode(token, %{complete: true}) || fail("invalid token")
    if decoded.signature == "", do: fail("jwt signature is required")
    alg = decoded.header["alg"]
    unless alg in algorithms, do: fail("invalid algorithm")
    check_key!(key, alg)

    case JOSE.JWT.verify_strict(key, [alg], token) do
      {true, %JOSE.JWT{fields: p}, _} ->
        validate_claims(p, opts, tolerance)
        if opts["complete"], do: %{decoded | payload: p}, else: p

      _ ->
        fail("invalid signature")
    end
  end

  defp validate_claims(p, o, t) do
    now = System.system_time(:second)

    if Map.has_key?(p, "nbf") do
      unless is_number(p["nbf"]), do: fail("invalid nbf value")
      if p["nbf"] > now + t, do: fail("jwt not active")
    end

    if Map.has_key?(p, "exp") do
      unless is_number(p["exp"]), do: fail("invalid exp value")
      if now >= p["exp"] + t, do: fail("jwt expired")
    end

    if o["audience"] do
      accepted = List.wrap(o["audience"])

      unless Enum.any?(List.wrap(p["aud"]), &(&1 in accepted)),
        do: fail("jwt audience invalid. expected: " <> Enum.join(accepted, " or "))
    end

    if o["issuer"] && p["iss"] not in List.wrap(o["issuer"]),
      do: fail("jwt issuer invalid. expected: " <> Enum.join(List.wrap(o["issuer"]), ","))

    if o["subject"] && p["sub"] != o["subject"],
      do: fail("jwt subject invalid. expected: " <> o["subject"])

    if o["maxAge"] do
      unless is_number(p["iat"]), do: fail("iat required when maxAge is specified")
      if now >= floor(p["iat"] + duration(o["maxAge"], "maxAge")) + t, do: fail("maxAge exceeded")
    end
  end
end
