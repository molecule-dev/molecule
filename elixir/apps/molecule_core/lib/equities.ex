defmodule Molecule.EquityPrices.Transport do
  @moduledoc false
  defmodule Error do
    defexception [:message, :code, :retry_after_seconds, :status]
  end

  def fail(msg, code \\ "UPSTREAM_ERROR"), do: raise(Error, message: msg, code: code)

  def key(opts, env, provider) do
    k = opts[:api_key] || System.get_env(env <> "_API_KEY")

    unless is_binary(k) and k != "",
      do:
        fail(
          "#{provider} API key not configured. Set #{env}_API_KEY or pass apiKey to createProvider().",
          "MISSING_API_KEY"
        )

    k
  end

  def request(opts, env, host, path, params) do
    base = String.trim_trailing(opts[:base_url] || System.get_env(env <> "_BASE_URL", host), "/")
    url = base <> path <> "?" <> URI.encode_query(params)

    args =
      [
        url: url,
        headers: [{"accept", "application/json"}],
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: opts[:timeout] || 10000
      ] ++ Keyword.take(opts, [:plug])

    case Req.request(Molecule.Services.connection(args)) do
      {:ok, %{status: s, body: b}} when s in 200..299 ->
        case Jason.decode(b) do
          {:ok, data} -> {:ok, data}
          _ -> {:ok, nil}
        end

      {:ok, resp} ->
        {:error, resp.status, resp, url}

      {:error, _} ->
        :unavailable
    end
  end

  def parallel(fns) do
    Task.async_stream(
      fns,
      fn f ->
        try do
          {:value, f.()}
        rescue
          e -> {:error, e}
        end
      end,
      timeout: :infinity,
      max_concurrency: 3
    )
    |> Enum.map(fn
      {:ok, {:value, v}} -> v
      {:ok, {:error, e}} -> raise e
    end)
  end

  def enc(s), do: URI.encode(s, &URI.char_unreserved?/1)
  def compact(m), do: Map.reject(m, fn {_, v} -> v in [nil, ""] end)
  def number(v) when is_number(v), do: v
  def number(_), do: nil

  def iso(s) do
    case DateTime.from_iso8601(s) do
      {:ok, dt, _} -> Molecule.CryptoPrices.Transport.iso(DateTime.to_unix(dt, :millisecond))
      _ -> nil
    end
  end
end

defmodule Molecule.EquityPrices.AlphaVantage do
  @behaviour Molecule.EquityPrices
  import Molecule.EquityPrices.Transport
  def name, do: "alpha-vantage"

  @ranges %{
    "1d" => 8,
    "5d" => 40,
    "1m" => 22,
    "3m" => 66,
    "6m" => 132,
    "1y" => 264,
    "5y" => 1320,
    "max" => 9_007_199_254_740_991
  }
  def sanitize_url(url),
    do: Regex.replace(~r/([?&])apikey=[^&]*/i, url, "\\1apikey=REDACTED", global: false)

  defp num(s) when is_binary(s) do
    case Float.parse(String.trim(s)) do
      {n, ""} -> if n == trunc(n), do: trunc(n), else: n
      _ -> nil
    end
  end

  defp num(n), do: number(n)

  defp get(opts, fun, params) do
    k = key(opts, "ALPHA_VANTAGE", "Alpha Vantage")

    case request(
           opts,
           "ALPHA_VANTAGE",
           "https://www.alphavantage.co",
           "/query",
           [function: fun, apikey: k] ++ params
         ) do
      :unavailable ->
        fail("Alpha Vantage request failed.")

      {:error, s, _, _} ->
        fail(
          "Alpha Vantage request failed with status #{s}",
          if(s == 429, do: "RATE_LIMITED", else: "UPSTREAM_ERROR")
        )

      {:ok, b} when is_map(b) ->
        msg = b["Note"] || b["Information"]

        if is_binary(msg) and Regex.match?(~r/thank you for using alpha vantage/i, msg),
          do: fail("Alpha Vantage rate limit reached. Try again shortly.", "RATE_LIMITED")

        if is_binary(b["Error Message"]) and b["Error Message"] != "",
          do: fail("Alpha Vantage rejected the request.")

        b

      _ ->
        fail("Alpha Vantage returned an invalid response.")
    end
  end

  @impl true
  def get_quote(opts, symbol) do
    b = get(opts, "GLOBAL_QUOTE", symbol: symbol)["Global Quote"]

    if b["05. price"] in [nil, ""],
      do: fail("Alpha Vantage returned no quote for symbol #{symbol}")

    price =
      num(b["05. price"]) ||
        fail("Alpha Vantage returned no price for symbol #{b["01. symbol"] || symbol}")

    ts =
      case b["07. latest trading day"] do
        d when d in [nil, ""] -> DateTime.to_iso8601(DateTime.utc_now(:millisecond))
        d -> iso(d <> "T00:00:00Z") || fail("Alpha Vantage returned an invalid quote timestamp.")
      end

    %{
      "symbol" => if(b["01. symbol"] in [nil, ""], do: symbol, else: b["01. symbol"]),
      "price" => price,
      "currency" => "USD",
      "ts" => ts
    }
  end

  @impl true
  def get_historical(opts, symbol, range) do
    count = Map.fetch!(@ranges, range)
    args = [symbol: symbol, outputsize: if(count > 132, do: "full", else: "compact")]

    data =
      if range in ["1d", "5d"] do
        get(opts, "TIME_SERIES_INTRADAY", args ++ [interval: "60min"])["Time Series (60min)"]
      else
        get(opts, "TIME_SERIES_DAILY", args)["Time Series (Daily)"]
      end

    rows =
      if is_map(data), do: Enum.sort(data) |> Enum.take(-min(count, map_size(data))), else: []

    for {s, b} <- rows,
        price = num(b["4. close"]),
        date =
          iso(
            if(String.contains?(s, " "),
              do: String.replace(s, " ", "T") <> "Z",
              else: s <> "T00:00:00Z"
            )
          ),
        do: %{"close" => price, "ts" => date}
  end

  @impl true
  def search_symbol(opts, q) do
    matches = get(opts, "SYMBOL_SEARCH", keywords: q)["bestMatches"]

    for row <- if(is_list(matches), do: matches, else: []),
        row["1. symbol"] not in [nil, ""],
        row["2. name"] not in [nil, ""],
        do:
          compact(%{
            "symbol" => row["1. symbol"],
            "name" => row["2. name"],
            "exchange" => row["4. region"],
            "currency" => row["8. currency"]
          })
  end

  @impl true
  def get_fundamentals(opts, symbol) do
    b = get(opts, "OVERVIEW", symbol: symbol)

    compact(%{
      "symbol" => if(b["Symbol"] in [nil, ""], do: symbol, else: b["Symbol"]),
      "marketCap" => num(b["MarketCapitalization"]),
      "peRatio" => num(b["PERatio"]),
      "eps" => num(b["EPS"]),
      "dividendYield" => num(b["DividendYield"]),
      "currency" => if(b["Currency"] != "None", do: b["Currency"])
    })
  end

  @impl true
  def list_supported_exchanges(_),
    do: ["NYSE", "NASDAQ", "AMEX", "BATS", "NYSE ARCA", "NYSE MKT", "OTC"]
end

defmodule Molecule.EquityPrices.IEX do
  @behaviour Molecule.EquityPrices
  import Molecule.EquityPrices.Transport
  def name, do: "iex"

  def sanitize_url(url),
    do: Regex.replace(~r/([?&])token=[^&]*/i, url, "\\1token=REDACTED", global: false)

  defp get(opts, path) do
    k = key(opts, "IEX", "IEX Cloud")

    case request(opts, "IEX", "https://cloud.iexapis.com/stable", path, token: k) do
      {:ok, data} ->
        data

      {:error, 402, _, url} ->
        fail(
          "IEX Cloud quota exhausted or payment required for #{sanitize_url(url)} (status 402)",
          "RATE_LIMITED"
        )

      {:error, s, _, url} ->
        fail("IEX Cloud request to #{sanitize_url(url)} failed with status #{s}")

      :unavailable ->
        fail("IEX Cloud request failed.")
    end
  end

  @impl true
  def get_quote(opts, symbol) do
    b = get(opts, "/stock/#{enc(symbol)}/quote")

    price =
      number(b["latestPrice"]) || number(b["close"]) ||
        fail("IEX Cloud returned no price for symbol #{b["symbol"] || symbol}")

    compact(%{
      "symbol" => b["symbol"] || symbol,
      "price" => price,
      "currency" => b["currency"] || "USD",
      "ts" => Molecule.CryptoPrices.Transport.iso(number(b["latestUpdate"])),
      "exchange" => b["primaryExchange"]
    })
  end

  @impl true
  def get_historical(opts, symbol, range) do
    rows = get(opts, "/stock/#{enc(symbol)}/chart/#{enc(range)}")

    for row <- if(is_list(rows), do: rows, else: []),
        is_number(row["close"]),
        row["date"],
        ts = iso(row["date"] <> "T" <> (row["minute"] || "00:00") <> ":00Z"),
        do: %{"close" => row["close"], "ts" => ts}
  end

  @impl true
  def search_symbol(opts, q) do
    rows = get(opts, "/search/#{enc(q)}")

    for row <- if(is_list(rows), do: rows, else: []),
        row["symbol"] not in [nil, ""],
        row["securityName"] not in [nil, ""],
        do:
          compact(%{
            "symbol" => row["symbol"],
            "name" => row["securityName"],
            "exchange" => row["exchange"],
            "currency" => row["currency"]
          })
  end

  @impl true
  def get_fundamentals(opts, symbol) do
    [company, stats] =
      parallel([
        fn -> get(opts, "/stock/#{enc(symbol)}/company") end,
        fn -> get(opts, "/stock/#{enc(symbol)}/stats") end
      ])

    compact(%{
      "symbol" => company["symbol"] || symbol,
      "marketCap" => number(stats["marketcap"]),
      "peRatio" => number(stats["peRatio"]),
      "eps" => number(stats["ttmEPS"]),
      "dividendYield" => if(is_number(stats["dividendYield"]), do: stats["dividendYield"] / 100)
    })
  end

  @impl true
  def list_supported_exchanges(_),
    do: ["NYSE", "NASDAQ", "AMEX", "BATS", "NYSE ARCA", "IEX", "OTC"]
end

defmodule Molecule.EquityPrices.Polygon do
  @behaviour Molecule.EquityPrices
  import Molecule.EquityPrices.Transport
  alias Molecule.EquityPrices.Transport.Error
  def name, do: "polygon"

  @ranges %{
    "1d" => {"5/minute", 1, 80},
    "5d" => {"30/minute", 5, 80},
    "1m" => {"1/day", 31, 22},
    "3m" => {"1/day", 92, 66},
    "6m" => {"1/day", 183, 132},
    "1y" => {"1/day", 366, 264},
    "5y" => {"1/week", 1825, 264},
    "max" => {"1/month", 18250, 9_007_199_254_740_991}
  }
  def sanitize_url(url),
    do: Regex.replace(~r/([?&])apikey=[^&]*/i, url, "\\1apiKey=REDACTED", global: false)

  defp get(opts, path, args \\ []) do
    k = key(opts, "POLYGON", "Polygon.io")

    case request(opts, "POLYGON", "https://api.polygon.io", path, args ++ [{"apiKey", k}]) do
      {:ok, b} when is_map(b) ->
        if is_binary(b["status"]) and b["status"] not in ["OK", "DELAYED"],
          do: fail("Polygon rejected the request.")

        b

      {:ok, _} ->
        fail("Polygon returned an invalid response.")

      {:error, 429, r, _} ->
        raw = List.first(Req.Response.get_header(r, "retry-after"))

        delay =
          case Float.parse(String.trim(raw || "")) do
            {n, ""} when n >= 0 -> ceil(n)
            _ -> Molecule.Hosted.AI.retry(raw)
          end

        raise Error,
          message: "Polygon.io rate limit reached. Try again shortly.",
          code: "RATE_LIMITED",
          retry_after_seconds: delay

      {:error, s, _, _} ->
        fail("Polygon.io request failed with status #{s}")

      :unavailable ->
        fail("Polygon request failed.")
    end
  end

  defp timestamp(n) when is_number(n) and abs(n) <= 253_402_300_799_999,
    do: Molecule.CryptoPrices.Transport.iso(n)

  defp timestamp(_), do: nil
  @impl true
  def get_quote(opts, symbol) do
    b = get(opts, "/v2/last/trade/" <> enc(symbol))
    p = b["results"]["p"]
    if !is_number(p), do: fail("Polygon.io returned no quote for symbol #{symbol}")
    t = b["results"]["t"]
    ms = if is_number(t), do: floor(t / 1_000_000), else: System.system_time(:millisecond)
    time = timestamp(ms) || fail("Polygon returned an invalid quote timestamp.")

    %{
      "symbol" => if(b["ticker"] in [nil, ""], do: symbol, else: b["ticker"]),
      "price" => p,
      "ts" => time,
      "currency" => "USD"
    }
  end

  @impl true
  def get_historical(opts, symbol, range) do
    {period, days, limit} = Map.fetch!(@ranges, range)
    today = Date.utc_today()
    path = "/v2/aggs/ticker/#{enc(symbol)}/range/#{period}/#{Date.add(today, -days)}/#{today}"
    rows = get(opts, path, adjusted: true, sort: "asc", limit: 5000)["results"]

    if is_list(rows) do
      rows
      |> Enum.take(-min(limit, length(rows)))
      |> Enum.flat_map(fn bar ->
        ts = timestamp(bar["t"])
        if is_number(bar["c"]) && ts, do: [%{"ts" => ts, "close" => bar["c"]}], else: []
      end)
      |> Enum.sort_by(& &1["ts"])
    else
      []
    end
  end

  defp currency(nil), do: nil
  defp currency(s), do: String.upcase(s)
  @impl true
  def search_symbol(opts, q) do
    rows =
      get(opts, "/v3/reference/tickers", search: q, active: true, market: "stocks", limit: 10)[
        "results"
      ]

    for row <- if(is_list(rows), do: rows, else: []),
        row["ticker"] not in [nil, ""],
        row["name"] not in [nil, ""],
        do:
          compact(%{
            "symbol" => row["ticker"],
            "name" => row["name"],
            "exchange" => row["primary_exchange"],
            "currency" => currency(row["currency_name"])
          })
  end

  @impl true
  def get_fundamentals(opts, symbol) do
    [details, financials, price] =
      parallel([
        fn -> get(opts, "/v3/reference/tickers/" <> enc(symbol))["results"] end,
        fn -> get(opts, "/vX/reference/financials", ticker: symbol, limit: 1)["results"] end,
        fn ->
          try do
            get_quote(opts, symbol)["price"]
          rescue
            Error -> nil
          end
        end
      ])

    recent = List.first(financials || [])["financials"]["income_statement"]

    eps =
      number(
        recent["diluted_earnings_per_share"]["value"] ||
          recent["basic_earnings_per_share"]["value"]
      )

    compact(%{
      "symbol" => if(details["ticker"] in [nil, ""], do: symbol, else: details["ticker"]),
      "marketCap" => number(details["market_cap"]),
      "currency" => currency(details["currency_name"]),
      "eps" => eps,
      "peRatio" => if(price && eps && eps != 0, do: price / eps)
    })
  end

  @impl true
  def list_supported_exchanges(opts) do
    rows = get(opts, "/v3/reference/exchanges", asset_class: "stocks")["results"] || []

    codes =
      for row <- rows,
          row["type"] in [nil, "", "exchange"],
          code = row["acronym"] || row["mic"] || row["operating_mic"],
          is_binary(code),
          code != "",
          do: code

    Enum.sort(Enum.uniq(codes))
  end
end
