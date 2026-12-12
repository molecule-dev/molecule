defmodule Molecule.Breach do
  @moduledoc "Pwned Passwords range lookup. Only the five-character prefix leaves the process."

  def split(text) do
    <<prefix::binary-size(5), suffix::binary>> = Base.encode16(:crypto.hash(:sha, text))
    {prefix, suffix}
  end

  def count(body, suffix) do
    suffix = String.upcase(suffix)

    body
    |> String.split("\n")
    |> Enum.find_value(0, fn line ->
      with [hash, n] <- String.split(line, ":", parts: 2), ^suffix <- String.upcase(hash) do
        case Integer.parse(String.trim(n)) do
          {value, _} when value > 0 -> value
          _ -> 0
        end
      else
        _ -> nil
      end
    end)
  end

  def check(text, opts \\ []) do
    {prefix, suffix} = split(text)
    padding = Keyword.get(opts, :padding, true)
    key = "breach-check:#{prefix}:" <> if(padding, do: "padded", else: "plain")
    cache = opts[:cache]

    body =
      case cache && cache.get(key) do
        {:ok, value} when is_binary(value) ->
          value

        _ ->
          value = range(prefix, padding, opts)

          if cache,
            do: cache.set(key, value, ttl: Keyword.get(opts, :cache_ttl_ms, 60_000) / 1000)

          value
      end

    n = count(body, suffix)
    %{"pwned" => n > 0, "count" => n}
  end

  defp range(prefix, padding, opts) do
    root = Keyword.get(opts, :api_url, "https://api.pwnedpasswords.com/range")
    headers = if padding, do: [{"add-padding", "true"}], else: []

    args = [
      url: String.trim_trailing(root, "/") <> "/" <> prefix,
      method: :get,
      headers: [{"user-agent", opts[:user_agent] || "molecule-api-breach-check"} | headers],
      receive_timeout: opts[:timeout_ms] || 5000,
      decode_body: false
    ]

    case Molecule.Services.request(opts, args) do
      {:ok, value} ->
        value

      {:error, {:http, status}} ->
        raise "breach-check: HIBP API returned #{status} #{Plug.Conn.Status.reason_phrase(status)}"

      {:error, _} ->
        raise "breach-check: range lookup failed"
    end
  end
end
