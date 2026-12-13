defmodule MoleculeWeb.CookieParser.Signed do
  @moduledoc "Decode the first occurrence of each cookie and verify HMAC signatures with rotating keys."
  import Plug.Conn

  def factory(secret \\ nil, opts \\ []) do
    keys = List.wrap(secret)

    if secret == [] or Enum.any?(keys, &(&1 in [nil, ""])),
      do: raise(ArgumentError, "Cookie signing secrets must be nonempty")

    decode = opts[:decode] || (&decode/1)

    fn conn ->
      case conn.req_cookies do
        %Plug.Conn.Unfetched{} ->
          pairs = get_req_header(conn, "cookie") |> Enum.flat_map(&String.split(&1, ";"))

          {cookies, signed} =
            Enum.reduce(pairs, {%{}, %{}}, &parse(&1, &2, keys, decode, opts[:quoted]))

          %{conn | req_cookies: cookies, cookies: cookies} |> put_private(:signed_cookies, signed)

        _ ->
          conn
      end
    end
  end

  defp decode(text) do
    if Regex.match?(~r/%(?![A-Fa-f0-9]{2})/, text), do: text, else: URI.decode(text)
  end

  defp parse(pair, {cookies, signed} = acc, keys, decode, quoted) do
    with [name, raw] <- String.split(pair, "=", parts: 2),
         name = String.trim(name),
         false <- Map.has_key?(cookies, name) or Map.has_key?(signed, name) do
      raw = String.trim(raw)

      raw =
        if !quoted and String.starts_with?(raw, "\"") and String.ends_with?(raw, "\""),
          do: String.slice(raw, 1, max(0, String.length(raw) - 2)),
          else: raw

      value =
        try do
          result = decode.(raw)
          if String.valid?(result), do: result, else: raw
        rescue
          _ -> raw
        end

      case value do
        "s:" <> signed_value when keys != [] ->
          {cookies, Map.put(signed, name, json(unsign(signed_value, keys)))}

        _ ->
          {Map.put(cookies, name, json(value)), signed}
      end
    else
      _ -> acc
    end
  end

  defp json("j:" <> raw = original) do
    case Jason.decode(raw) do
      {:ok, value} when value not in [nil, false, 0, 0.0, ""] -> value
      _ -> original
    end
  end

  defp json(v), do: v

  defp unsign(signed, keys) do
    size = byte_size(signed) - 44

    case signed do
      <<value::binary-size(size), ".", signature::binary-size(43)>> ->
        if Enum.any?(keys, fn key ->
             mac = :crypto.mac(:hmac, :sha256, key, value) |> Base.encode64(padding: false)
             Plug.Crypto.secure_compare(mac, signature)
           end),
           do: value,
           else: false

      _ ->
        false
    end
  end
end

defmodule MoleculeWeb.CookieParser.Wire do
  @moduledoc "Set-Cookie serialization with millisecond lifetimes and HMAC-SHA256 signing."
  def sign_cookie(value, key) do
    mac = :crypto.mac(:hmac, :sha256, key, value) |> Base.encode64(padding: false)
    "s:" <> value <> "." <> mac
  end

  def serialize_cookie(name, value, opts, key \\ nil, now \\ System.system_time(:millisecond)) do
    unless Regex.match?(~r/\A[!#$%&'*+.^_`|~0-9A-Za-z-]+\z/, name),
      do: raise(ArgumentError, "Invalid cookie name.")

    value =
      if opts["signed"] do
        if key in [nil, ""],
          do: raise(ArgumentError, "Signed cookies require a configured cookie signing secret.")

        sign_cookie(value, key)
      else
        value
      end

    encode =
      opts["encode"] || fn s -> URI.encode(s, &(URI.char_unreserved?(&1) or &1 in ~c"!'()*")) end

    encoded = encode.(value)

    unless Regex.match?(~r/\A[\x21-\x3A\x3C-\x7E]*\z/, encoded),
      do: raise(ArgumentError, "Invalid cookie value.")

    age = opts["maxAge"]
    domain = opts["domain"]
    path = Map.get(opts, "path", "/")

    if domain && !Regex.match?(~r/\A\.?[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\z/, domain),
      do: raise(ArgumentError, "Invalid cookie domain.")

    if path && !Regex.match?(~r/\A[\x20-\x3A\x3C-\x7E]*\z/, path),
      do: raise(ArgumentError, "Invalid cookie path.")

    expires = if age, do: DateTime.from_unix!(now + age, :millisecond), else: opts["expires"]

    [
      name <> "=" <> encoded,
      if(age, do: "Max-Age=#{floor(age / 1000)}"),
      if(domain, do: "Domain=" <> domain),
      if(path, do: "Path=" <> path),
      if(expires, do: "Expires=" <> Req.Utils.format_http_date(expires)),
      if(opts["httpOnly"], do: "HttpOnly"),
      if(opts["secure"], do: "Secure"),
      if(opts["partitioned"], do: "Partitioned"),
      attribute("Priority", opts["priority"], ~w(low medium high)),
      attribute("SameSite", opts["sameSite"], ~w(strict lax none))
    ]
    |> Enum.reject(&is_nil/1)
    |> Enum.join("; ")
  end

  defp attribute(_, v, _) when v in [nil, false], do: nil
  defp attribute("SameSite", true, _), do: "SameSite=Strict"

  defp attribute(name, v, allowed) do
    s = String.downcase(v)
    unless s in allowed, do: raise(ArgumentError, "Invalid cookie attribute.")
    name <> "=" <> String.capitalize(s)
  end
end
