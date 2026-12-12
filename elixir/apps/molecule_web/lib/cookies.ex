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
          {cookies, signed} = Enum.reduce(pairs, {%{}, %{}}, &parse(&1, &2, keys, decode))
          %{conn | req_cookies: cookies, cookies: cookies} |> put_private(:signed_cookies, signed)

        _ ->
          conn
      end
    end
  end

  defp decode(text) do
    if Regex.match?(~r/%(?![A-Fa-f0-9]{2})/, text), do: text, else: URI.decode(text)
  end

  defp parse(pair, {cookies, signed} = acc, keys, decode) do
    with [name, raw] <- String.split(pair, "=", parts: 2),
         name = String.trim(name),
         false <- Map.has_key?(cookies, name) or Map.has_key?(signed, name) do
      raw = String.trim(raw)

      raw =
        if String.starts_with?(raw, "\"") and String.ends_with?(raw, "\""),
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
