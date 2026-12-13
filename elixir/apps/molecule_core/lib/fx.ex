defmodule Molecule.FxRates.Snapshots do
  @moduledoc "Foreign exchange snapshots cached per provider and in the optional cache bond."
  use Agent
  alias Molecule.Cache

  def start_link(opts, mod),
    do:
      Agent.start_link(
        fn -> %{module: mod, opts: opts, entries: %{}, ttl: opts[:cache_ttl_ms] || 3_600_000} end,
        Keyword.take(opts, [:name])
      )

  defp now, do: System.monotonic_time(:millisecond)

  defp local(pid, key, value, ttl) do
    if ttl > 0 do
      Agent.update(pid, fn state ->
        entries = Map.reject(state.entries, fn {_, {_, expires}} -> expires <= now() end)
        %{state | entries: Map.put(entries, key, {value, now() + ttl})}
      end)
    end

    value
  end

  defp shared(mod, key), do: "molecule:fx-rates:" <> mod.name() <> ":" <> key

  def put(pid, key, value) do
    {ttl, mod} = Agent.get(pid, &{&1.ttl, &1.module})
    local(pid, key, value, ttl)

    if key != "currencies" and Cache.has_provider?() do
      try do
        Cache.set(shared(mod, key), value, ttl: max(1, div(ttl, 1000)))
      rescue
        _ -> :ok
      catch
        :exit, _ -> :ok
      end
    end

    value
  end

  def get(pid, key) do
    {entry, ttl, mod} = Agent.get(pid, &{&1.entries[key], &1.ttl, &1.module})
    time = now()

    case entry do
      {value, expires} when expires > time ->
        value

      _ ->
        if key != "currencies" and Cache.has_provider?() do
          try do
            case Cache.get(shared(mod, key)) do
              {:ok, %{"rates" => rates} = snapshot} when is_map(rates) ->
                local(pid, key, snapshot, ttl)

              _ ->
                nil
            end
          rescue
            _ -> nil
          catch
            :exit, _ -> nil
          end
        end
    end
  end

  def opts(pid), do: Agent.get(pid, & &1.opts)

  def date_key(%DateTime{} = dt),
    do:
      dt
      |> DateTime.to_unix(:millisecond)
      |> DateTime.from_unix!(:millisecond)
      |> DateTime.to_date()
      |> Date.to_iso8601()

  def date_key(%Date{} = d), do: Date.to_iso8601(d)
  def date_key(<<date::binary-size(10)>>), do: Date.from_iso8601!(date) |> Date.to_iso8601()

  def date_key(s) do
    {:ok, dt, _} = DateTime.from_iso8601(s)
    date_key(dt)
  end

  def rate(_, from, from, _), do: 1

  def rate(%{"rates" => rates}, from, to, provider) do
    if !Map.has_key?(rates, from),
      do: raise("#{provider} snapshot does not include source currency: #{from}")

    if !Map.has_key?(rates, to),
      do: raise("#{provider} snapshot does not include target currency: #{to}")

    rates[to] / rates[from]
  end

  def fetch(opts, url, accept) do
    args =
      [
        url: url,
        headers: [{"accept", accept}],
        decode_body: false,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout] || 10000
      ] ++ Keyword.take(opts, [:plug])

    case Req.request(Molecule.Services.connection(args)) do
      {:ok, resp} -> resp
      {:error, _} -> raise "Exchange rate request failed."
    end
  end

  defmacro __using__(label) do
    quote do
      @behaviour Molecule.FxRates
      alias Molecule.FxRates.Snapshots
      def child_spec(opts), do: %{id: __MODULE__, start: {__MODULE__, :start_link, [opts]}}
      def start_link(opts), do: Snapshots.start_link(opts, __MODULE__)
      def compute_rate(snapshot, from, to), do: Snapshots.rate(snapshot, from, to, unquote(label))
      @impl true
      def get_rate(pid, from, to, options),
        do: compute_rate(resolve(pid, options["asOf"]), from, to)

      @impl true
      def get_daily_rates(pid, options) do
        s = resolve(pid, options["asOf"])
        %{"pivot" => s["base"] || "EUR", "rates" => s["rates"], "asOf" => s["asOf"]}
      end

      @impl true
      def convert(pid, amount, from, to, options),
        do: floor(amount * get_rate(pid, from, to, options) + 0.5)
    end
  end
end

defmodule Molecule.FxRates.ECB do
  use Molecule.FxRates.Snapshots, "ECB"
  def name, do: "ecb"

  defp cubes(nodes) do
    for {name, attrs, children} <- nodes,
        List.last(String.split(name, ":")) == "Cube",
        do: {Map.new(attrs), children}
  end

  def parse_ecb_xml(xml) do
    dated =
      with {:ok, {n, _, nodes}} <- Saxy.SimpleForm.parse_string(xml),
           "Envelope" <- List.last(String.split(n, ":")) do
        for {_, children} <- cubes(nodes), {%{"time" => time}, leaves} <- cubes(children) do
          if not match?({:ok, _}, Date.from_iso8601(time)),
            do: raise("ECB feed contained an invalid date: #{time}")

          rates =
            for {%{"currency" => currency, "rate" => rate}, _} <- cubes(leaves),
                currency != "",
                {number, ""} <- [Float.parse(rate)],
                into: %{"EUR" => 1},
                do: {currency, number}

          %{"asOf" => time <> "T00:00:00.000Z", "rates" => rates}
        end
      else
        _ -> []
      end

    if dated == [], do: raise("ECB XML did not contain any dated <Cube> nodes")
    Enum.sort_by(dated, & &1["asOf"], :desc)
  end

  defp fetch(pid, kind) do
    opts = Snapshots.opts(pid)

    base =
      opts[:base_url] || System.get_env("ECB_FX_BASE_URL") ||
        "https://www.ecb.europa.eu/stats/eurofxref"

    path =
      if kind == :daily,
        do: opts[:daily_path] || "eurofxref-daily.xml",
        else: opts[:historical_path] || "eurofxref-hist-90d.xml"

    case Snapshots.fetch(opts, base <> "/" <> path, "application/xml, text/xml") do
      %{status: status, body: body} when status in 200..299 -> parse_ecb_xml(body)
      %{status: status} -> raise "ECB feed request failed with status #{status}"
    end
  end

  defp resolve(pid, nil) do
    Snapshots.get(pid, "latest") ||
      (
        snapshot = hd(fetch(pid, :daily))
        Snapshots.put(pid, "latest", snapshot)
        Snapshots.put(pid, Snapshots.date_key(snapshot["asOf"]), snapshot)
      )
  end

  defp resolve(pid, date) do
    key = Snapshots.date_key(date)
    latest = resolve(pid, nil)

    if Snapshots.date_key(latest["asOf"]) == key do
      latest
    else
      Snapshots.get(pid, key) ||
        (
          snapshots = fetch(pid, :historical)
          target = Enum.find(snapshots, &(Snapshots.date_key(&1["asOf"]) <= key))

          if !target,
            do:
              raise(
                "ECB historical feed has no snapshot at or before #{key} (90-day window only)"
              )

          for s <- snapshots, do: Snapshots.put(pid, Snapshots.date_key(s["asOf"]), s)
          target
        )
    end
  end

  @impl true
  def list_supported_currencies(pid), do: resolve(pid, nil)["rates"] |> Map.keys() |> Enum.sort()
end

defmodule Molecule.FxRates.OpenExchange do
  use Molecule.FxRates.Snapshots, "OpenExchange"
  def name, do: "openexchange"

  def snapshot_from_body(body) do
    dt = DateTime.from_unix!(trunc(body["timestamp"] * 1000), :millisecond)

    %{
      "asOf" => DateTime.to_iso8601(dt),
      "base" => body["base"],
      "rates" => Map.put(body["rates"], body["base"], 1)
    }
  end

  defp fetch(pid, path, params) do
    opts = Snapshots.opts(pid)

    base =
      opts[:base_url] || System.get_env("OPENEXCHANGE_FX_BASE_URL") ||
        "https://openexchangerates.org/api"

    key = opts[:app_id] || System.get_env("OPENEXCHANGE_APP_ID")

    if key in [nil, ""],
      do:
        raise(
          "OpenExchangeRates provider is missing app_id (set OPENEXCHANGE_APP_ID or pass config.appId)"
        )

    url = base <> "/" <> path

    case Snapshots.fetch(
           opts,
           url <> "?" <> URI.encode_query(params ++ [{"app_id", key}]),
           "application/json"
         ) do
      %{status: status, body: body} when status in 200..299 ->
        Jason.decode!(body)

      %{status: status} ->
        safe = url <> if(params == [], do: "", else: "?" <> URI.encode_query(params))
        raise "OpenExchange request to #{safe} failed with status #{status}"
    end
  end

  defp resolve(pid, date) do
    key = if date, do: Snapshots.date_key(date), else: "latest"

    Snapshots.get(pid, key) ||
      (
        path = if date, do: "historical/" <> key <> ".json", else: "latest.json"

        snapshot =
          snapshot_from_body(fetch(pid, path, [{"base", Snapshots.opts(pid)[:base] || "USD"}]))

        Snapshots.put(pid, key, snapshot)
        if !date, do: Snapshots.put(pid, Snapshots.date_key(snapshot["asOf"]), snapshot)
        snapshot
      )
  end

  @impl true
  def list_supported_currencies(pid) do
    Snapshots.get(pid, "currencies") ||
      Snapshots.put(
        pid,
        "currencies",
        fetch(pid, "currencies.json", []) |> Map.keys() |> Enum.sort()
      )
  end
end
