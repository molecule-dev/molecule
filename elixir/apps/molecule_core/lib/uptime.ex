defmodule Molecule.Uptime do
  @moduledoc "Uptime specification validation, public target checks and probe verdicts."
  alias Molecule.Bond
  @callback probe(term(), map()) :: map()
  @limits %{
    maxUrlChars: 2048,
    minTimeoutMs: 1000,
    maxTimeoutMs: 30000,
    defaultTimeoutMs: 10000,
    maxExpectTextChars: 256,
    defaultDegradedLatencyMs: 2000,
    maxDegradedLatencyMs: 30000,
    maxRedirects: 3,
    maxBodyBytes: 1_000_000
  }
  def limits, do: @limits
  def set_provider(provider), do: Bond.bond("uptime", provider)
  def has_provider?, do: Bond.bonded?("uptime")

  def provider!,
    do:
      Bond.get("uptime") ||
        raise(ArgumentError, "Uptime provider not configured. Call setProvider() first.")

  def probe(spec) do
    {mod, ref} = provider!()
    mod.probe(ref, spec)
  end

  defp error(message), do: %{"ok" => false, "message" => message}

  defp text(v, max),
    do:
      is_binary(v) and v != "" and
        byte_size(:unicode.characters_to_binary(v, :utf8, :utf16)) <= max * 2

  defp range(v, min, max), do: is_number(v) and trunc(v) == v and v >= min and v <= max

  def valid_url?(url) do
    case URI.new(String.trim(url)) do
      {:ok, %URI{scheme: s, host: h, port: p}}
      when s in ["http", "https"] and h not in [nil, ""] and p in 0..65535 ->
        true

      _ ->
        false
    end
  end

  def validate(spec) when not is_map(spec), do: error(~s("spec" must be an object with a "url".))

  def validate(spec) do
    s = Map.merge(%{"method" => "GET", "timeoutMs" => 10000, "degradedLatencyMs" => 2000}, spec)

    cond do
      not text(s["url"], 2048) ->
        error(~s("url" must be 1-2048 characters.))

      not valid_url?(s["url"]) ->
        error(~s|"url" must be an absolute http(s) URL.|)

      s["method"] not in ~w(GET HEAD) ->
        error(~s("method" must be "GET" or "HEAD".))

      not range(s["timeoutMs"], 1000, 30000) ->
        error(~s("timeoutMs" must be an integer from 1000 to 30000.))

      Map.has_key?(s, "expectStatus") and not range(s["expectStatus"], 100, 599) ->
        error(~s("expectStatus" must be an integer from 100 to 599.))

      Map.has_key?(s, "expectText") and not text(s["expectText"], 256) ->
        error(~s("expectText" must be 1-256 characters.))

      s["expectText"] && s["method"] == "HEAD" ->
        error(~s("expectText" needs the body — HEAD carries none; use GET.))

      not range(s["degradedLatencyMs"], 0, 30000) ->
        error(~s("degradedLatencyMs" must be an integer from 0 to 30000.))

      true ->
        %{
          "ok" => true,
          "spec" =>
            Map.take(s, ~w(url method timeoutMs expectStatus expectText degradedLatencyMs))
        }
    end
  end

  def status(%{"failure" => reason}, _), do: down(reason)

  def status(%{"httpStatus" => code} = obs, s) do
    {status, message} =
      cond do
        s["expectStatus"] == code ->
          {"operational", nil}

        s["expectStatus"] ->
          {"down", ~s("expectStatus" wanted #{s["expectStatus"]}, got #{code}.)}

        code in 200..299 ->
          {"operational", nil}

        code in 300..399 ->
          {"degraded", "Ended on a redirect status (#{code})."}

        true ->
          {"down", "HTTP #{code}."}
      end

    cond do
      s["expectText"] && obs["expectTextMatched"] == false ->
        down(
          ~s("expectText" not found in the first 1000000 bytes) <>
            if(message, do: " — " <> message, else: "") <> "."
        )

      status == "operational" and is_number(obs["latencyMs"]) and
          obs["latencyMs"] > s["degradedLatencyMs"] ->
        %{
          "status" => "degraded",
          "message" =>
            "Responded in #{obs["latencyMs"]}ms (degraded threshold #{s["degradedLatencyMs"]}ms)."
        }

      message ->
        %{"status" => status, "message" => message}

      true ->
        %{"status" => status}
    end
  end

  def status(_, _), do: down("No response arrived.")
  defp down(reason), do: %{"status" => "down", "message" => reason}

  def ipv6_bytes(text) when is_binary(text) do
    with false <- String.contains?(text, "%"),
         {:ok, addr} <- :inet.parse_ipv6strict_address(String.to_charlist(text)) do
      Enum.flat_map(Tuple.to_list(addr), fn n -> :binary.bin_to_list(<<n::16>>) end)
    else
      _ -> nil
    end
  end

  def ipv6_bytes(_), do: nil

  def public_ipv4?(text) when is_binary(text) do
    case :inet.parse_ipv4strict_address(String.to_charlist(text)) do
      {:ok, ip} -> public?(ip)
      _ -> false
    end
  end

  def public_ipv4?(_), do: false

  def public_ipv6?(text) do
    case ipv6_bytes(text) do
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, a, b, c, d] -> public?({a, b, c, d})
      [32, 2 | _] -> false
      [32, 1, 13, 184 | _] -> false
      [32, 1, 0, d | _] when d <= 3 -> false
      [h | _] when h in 32..63 -> true
      _ -> false
    end
  end

  defp public?({a, b, c, _}) do
    not (a in [0, 10, 127] or a >= 224 or (a == 100 and b in 64..127) or (a == 169 and b == 254) or
           (a == 172 and b in 16..31) or (a == 192 and (b == 168 or (b == 0 and c in [0, 2]))) or
           (a == 198 and (b in [18, 19] or (b == 51 and c == 100))) or
           (a == 203 and b == 0 and c == 113))
  end

  def dialable?(addresses),
    do:
      Enum.all?(addresses, fn
        %{"address" => ip, "family" => 6} -> public_ipv6?(ip)
        %{"address" => ip, "family" => 4} -> public_ipv4?(ip)
        _ -> false
      end)

  def resolve(host, lookup \\ &lookup/1) do
    case lookup.(host) do
      [first | _] = answers -> if dialable?(answers), do: first
      _ -> nil
    end
  end

  def lookup(host) do
    name = String.to_charlist(host)

    case :inet.parse_strict_address(name) do
      {:ok, ip} ->
        [%{"address" => host, "family" => if(tuple_size(ip) == 4, do: 4, else: 6)}]

      _ ->
        for {family, n} <- [{:inet, 4}, {:inet6, 6}],
            {:ok, ips} <- [:inet.getaddrs(name, family)],
            ip <- ips,
            do: %{"family" => n, "address" => to_string(:inet.ntoa(ip))}
    end
  end
end
