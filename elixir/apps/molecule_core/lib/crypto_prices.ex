defmodule Molecule.CryptoPrices.Transport do
  defmodule Error do
    defexception [:message, :status, :code, :retry_after_seconds]
  end

  def get(opts, vendor, path, params \\ []) do
    {env, header, domain} =
      case vendor do
        "CoinGecko" ->
          {"COINGECKO", "x-cg-pro-api-key", "https://api.coingecko.com/api/v3"}

        "CoinMarketCap" ->
          {"COINMARKETCAP", "x-cmc_pro_api_key", "https://pro-api.coinmarketcap.com/v1"}
      end

    key = opts[:api_key] || System.get_env(env <> "_API_KEY")

    default =
      if vendor == "CoinGecko" and key not in [nil, ""],
        do: "https://pro-api.coingecko.com/api/v3",
        else: domain

    base = opts[:base_url] || System.get_env(env <> "_BASE_URL") || default
    query = if params == [], do: "", else: "?" <> URI.encode_query(params)
    headers = [{"accept", "application/json"}]
    headers = if key in [nil, ""], do: headers, else: [{header, key} | headers]

    args =
      [
        url: base <> path <> query,
        headers: headers,
        receive_timeout: opts[:timeout] || 10000,
        retry: false,
        redirect: false,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    case Req.request(Molecule.Services.connection(args)) do
      {:ok, %{status: 429} = resp} ->
        raw = List.first(Req.Response.get_header(resp, "retry-after"))

        delay =
          case Float.parse(String.trim(raw || "")) do
            {n, ""} when n >= 0 -> floor(n)
            _ -> Molecule.Hosted.AI.retry(raw)
          end

        raise Error,
          code: "RATE_LIMITED",
          retry_after_seconds: delay,
          message: "#{vendor} API rate limit exceeded (HTTP 429)"

      {:ok, %{status: status, body: body}} when status in 200..299 ->
        Jason.decode!(body)

      {:ok, %{status: status}} ->
        raise Error, status: status, message: "#{vendor} API request failed with status #{status}"

      {:error, _} ->
        raise Error, message: "#{vendor} API request failed"
    end
  end

  def iso(ms) when is_number(ms),
    do: DateTime.from_unix!(trunc(ms), :millisecond) |> DateTime.to_iso8601()

  def iso(nil), do: iso(System.system_time(:millisecond))

  def iso(s) do
    case DateTime.from_iso8601(s) do
      {:ok, dt, _} -> iso(DateTime.to_unix(dt, :millisecond))
      _ -> nil
    end
  end

  def number(n) when is_number(n), do: n
  def number(_), do: nil

  def price(vendor, id, vs, n, stats) do
    where = if stats, do: " in market_data", else: ""
    unless is_number(n), do: raise("#{vendor} returned no '#{vs}' price#{where} for coin '#{id}'")
    n
  end

  def listing(id, symbol, name, vs, price, rank, change, updated),
    do: %{
      "id" => to_string(id),
      "symbol" => symbol,
      "name" => name,
      "vsCurrency" => vs,
      "price" => price,
      "rank" => number(rank),
      "change24h" => number(change),
      "asOf" => iso(updated)
    }

  def quote_row(id, vs, price, change, updated),
    do: %{
      "id" => id,
      "vsCurrency" => vs,
      "price" => price,
      "change24h" => number(change),
      "asOf" => iso(updated)
    }

  def stats(row, data, cap, volume),
    do:
      Map.merge(row, %{
        "marketCap" => number(cap),
        "volume24h" => number(volume),
        "circulatingSupply" => number(data["circulating_supply"]),
        "totalSupply" => number(data["total_supply"])
      })
end

defmodule Molecule.CryptoPrices.CoinGecko do
  @behaviour Molecule.CryptoPrices
  alias Molecule.CryptoPrices.Transport, as: T
  @vendor "CoinGecko"
  def name, do: "coingecko"
  defp path(id), do: "/coins/" <> URI.encode(id, &(URI.char_unreserved?(&1) or &1 in ~c"!*'()"))
  @impl true
  def list_coins(opts, o) do
    vs = o["vsCurrency"] || "usd"

    params = [
      vs_currency: vs,
      order: if(o["order"] == "market-cap-asc", do: "market_cap_asc", else: "market_cap_desc"),
      per_page: o["limit"] || 100,
      page: o["page"] || 1,
      sparkline: false,
      price_change_percentage: "24h"
    ]

    for r <- T.get(opts, @vendor, "/coins/markets", params),
        do:
          T.listing(
            r["id"],
            r["symbol"],
            r["name"],
            vs,
            r["current_price"],
            r["market_cap_rank"],
            r["price_change_percentage_24h"],
            r["last_updated"]
          )
  end

  @impl true
  def get_price(opts, id, vs) do
    vs = vs || "usd"

    r =
      T.get(opts, @vendor, "/simple/price",
        ids: id,
        vs_currencies: vs,
        include_24hr_change: true,
        include_last_updated_at: true
      )[id]

    if !r, do: raise("CoinGecko returned no price data for coin '#{id}'")
    ts = if is_number(r["last_updated_at"]), do: r["last_updated_at"] * 1000
    T.quote_row(id, vs, T.price(@vendor, id, vs, r[vs], false), r[vs <> "_24h_change"], ts)
  end

  @impl true
  def get_historical(opts, id, days, vs) do
    r = T.get(opts, @vendor, path(id) <> "/market_chart", vs_currency: vs || "usd", days: days)
    for [ts, price] <- r["prices"], do: %{"ts" => T.iso(ts), "price" => price}
  end

  @impl true
  def list_supported_symbols(opts), do: for(r <- T.get(opts, @vendor, "/coins/list"), do: r["id"])
  @impl true
  def get_market_stats(opts, id, vs) do
    vs = vs || "usd"

    r =
      T.get(opts, @vendor, path(id),
        localization: false,
        tickers: false,
        market_data: true,
        community_data: false,
        developer_data: false,
        sparkline: false
      )

    data = r["market_data"] || %{}
    price = T.price(@vendor, id, vs, data["current_price"][vs], true)

    row =
      T.quote_row(
        id,
        vs,
        price,
        data["price_change_percentage_24h"],
        data["last_updated"] || r["last_updated"]
      )

    T.stats(row, data, data["market_cap"][vs], data["total_volume"][vs])
  end
end

defmodule Molecule.CryptoPrices.CoinMarketCap do
  @behaviour Molecule.CryptoPrices
  alias Molecule.CryptoPrices.Transport, as: T
  @vendor "CoinMarketCap"
  def name, do: "coinmarketcap"

  defp listings(opts, start, limit, vs, order),
    do:
      T.get(opts, @vendor, "/cryptocurrency/listings/latest",
        start: start,
        limit: limit,
        convert: String.upcase(vs),
        sort: "market_cap",
        sort_dir: order
      )["data"]

  defp pick(row, vs), do: row["quote"][String.upcase(vs)] || row["quote"][vs] || %{}

  defp lookup(opts, id, vs, times) do
    key = if Regex.match?(~r/^[0-9]+$/, String.trim(id)), do: :id, else: :symbol
    op = if times == [], do: "latest", else: "historical"
    params = [{key, id}] ++ times ++ [convert: String.upcase(vs)]
    data = T.get(opts, @vendor, "/cryptocurrency/quotes/" <> op, params)["data"]
    List.first(List.wrap(data[id] || data[String.upcase(id)]))
  end

  @impl true
  def list_coins(opts, o) do
    vs = o["vsCurrency"] || "usd"
    limit = o["limit"] || 100
    start = ((o["page"] || 1) - 1) * limit + 1
    order = if o["order"] == "market-cap-asc", do: "asc", else: "desc"

    for r <- listings(opts, start, limit, vs, order) do
      q = pick(r, vs)

      T.listing(
        r["id"],
        r["symbol"],
        r["name"],
        vs,
        q["price"] || 0,
        r["cmc_rank"],
        q["percent_change_24h"],
        q["last_updated"] || r["last_updated"]
      )
    end
  end

  @impl true
  def get_price(opts, id, vs), do: latest(opts, id, vs || "usd", false)
  @impl true
  def get_market_stats(opts, id, vs), do: latest(opts, id, vs || "usd", true)

  defp latest(opts, id, vs, stats) do
    r = lookup(opts, id, vs, [])

    if !r,
      do:
        raise(
          "CoinMarketCap returned no #{if stats, do: "market", else: "price"} data for coin '#{id}'"
        )

    q = pick(r, vs)
    price = T.price(@vendor, id, vs, q["price"], stats)

    row =
      T.quote_row(id, vs, price, q["percent_change_24h"], q["last_updated"] || r["last_updated"])

    if stats, do: T.stats(row, r, q["market_cap"], q["volume_24h"]), else: row
  end

  @impl true
  def get_historical(opts, id, days, vs) do
    now = opts[:now_ms] || System.system_time(:millisecond)
    days = if is_number(days) and days > 0, do: days, else: 1
    vs = vs || "usd"
    row = lookup(opts, id, vs, time_start: T.iso(now - days * 86_400_000), time_end: T.iso(now))

    for sample <- row["quotes"] || [],
        price = pick(sample, vs)["price"],
        is_number(price),
        do: %{"ts" => T.iso(sample["timestamp"]), "price" => price}
  end

  @impl true
  def list_supported_symbols(opts), do: symbols(opts, 1, [])

  defp symbols(opts, start, acc) do
    rows = listings(opts, start, 5000, "USD", "desc")
    next = Enum.reduce(rows, acc, fn r, list -> [to_string(r["id"]) | list] end)
    if length(rows) < 5000, do: Enum.reverse(next), else: symbols(opts, start + 5000, next)
  end
end
