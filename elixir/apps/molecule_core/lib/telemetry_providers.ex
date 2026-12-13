defmodule Molecule.Analytics.Mixpanel do
  @moduledoc "Mixpanel analytics bond with one-time missing-token warnings, debug logging, and multi-format timestamps."
  @behaviour Molecule.Analytics
  require Logger

  @impl true
  def flush(_), do: :ok

  defp endpoint(opts, path) do
    protocol = opts[:protocol] || "https"
    host = (opts[:host] || "api.mixpanel.com") |> String.trim_trailing("/")

    if String.starts_with?(host, "http://") or String.starts_with?(host, "https://"),
      do: host <> "/" <> path,
      else: protocol <> "://" <> host <> "/" <> path
  end

  defp warn_unconfigured_once do
    key = {:molecule_warned_unconfigured, :mixpanel}

    unless :persistent_term.get(key, false) do
      :persistent_term.put(key, true)
      Logger.warning("MIXPANEL_TOKEN is not set; Mixpanel analytics calls are no-ops.")
    end
  end

  defp normalize_timestamp(%DateTime{} = dt), do: DateTime.to_unix(dt)
  defp normalize_timestamp(n) when is_integer(n) and n > 10_000_000_000, do: div(n, 1000)
  defp normalize_timestamp(n) when is_integer(n), do: n

  defp normalize_timestamp(s) when is_binary(s) do
    case DateTime.from_iso8601(s) do
      {:ok, dt, _} -> DateTime.to_unix(dt)
      _ -> nil
    end
  end

  defp normalize_timestamp(_), do: nil

  @impl true
  def identify(opts, user) do
    base =
      %{}
      |> then(fn m -> if user[:email] != nil, do: Map.put(m, "$email", user[:email]), else: m end)
      |> then(fn m -> if user[:name] != nil, do: Map.put(m, "$name", user[:name]), else: m end)

    traits =
      (user[:traits] || %{})
      |> Enum.reject(fn {_, v} -> is_nil(v) end)
      |> Map.new(fn {k, v} -> {to_string(k), v} end)

    update(opts, "engage", %{"$distinct_id" => user.userId, "$set" => Map.merge(base, traits)})
  end

  @impl true
  def page(opts, view) do
    fields =
      for key <- [:name, :category, :url, :path, :referrer],
          v = view[key],
          into: %{},
          do: {"page_" <> to_string(key), v}

    track(
      opts,
      Map.merge(Map.delete(view, :timestamp), %{
        name: "Page View",
        properties: Map.merge(fields, view[:properties] || %{})
      })
    )
  end

  @impl true
  def group(opts, id, traits) do
    group_key =
      case opts[:group_type] || System.get_env("MIXPANEL_GROUP_TYPE") do
        v when is_binary(v) and v != "" -> v
        _ -> "company"
      end

    update(opts, "groups", %{
      "$group_key" => group_key,
      "$group_id" => id,
      "$set" => traits || %{}
    })
  end

  defp update(opts, path, fields) do
    with {:ok, token} <- Molecule.Services.credential(opts, "MIXPANEL_TOKEN") do
      payload = [Map.put(fields, "$token", token)]
      if opts[:debug], do: Logger.debug("Mixpanel #{path}: #{inspect(payload)}")

      case Molecule.Services.request(opts,
             method: :post,
             url: endpoint(opts, path),
             json: payload
           ) do
        {:ok, result} when result in [1, "1"] -> :ok
        {:ok, _} -> {:error, :rejected}
        error -> error
      end
    else
      {:error, :unconfigured} ->
        warn_unconfigured_once()
        :ok
    end
  end

  @impl true
  def track(opts, %{name: name} = event) do
    with {:ok, token} <- Molecule.Services.credential(opts, "MIXPANEL_TOKEN") do
      base = %{"distinct_id" => event[:userId] || event[:anonymousId]}
      ts = normalize_timestamp(event[:timestamp])
      base = if ts, do: Map.put(base, "time", ts), else: base

      props =
        base
        |> Map.reject(fn {_, v} -> is_nil(v) end)
        |> Map.merge(Map.new(event[:properties] || %{}, fn {k, v} -> {to_string(k), v} end))
        |> Map.put("token", token)
        |> Map.put("mp_lib", "elixir")

      payload = [%{event: name, properties: props}]
      if opts[:debug], do: Logger.debug("Mixpanel track: #{inspect(payload)}")

      case Molecule.Services.request(opts,
             method: :post,
             url: endpoint(opts, "track"),
             json: payload
           ) do
        {:ok, result} when result in [1, "1"] -> :ok
        {:ok, _} -> {:error, :rejected}
        error -> error
      end
    else
      {:error, :unconfigured} ->
        warn_unconfigured_once()
        :ok
    end
  end
end

defmodule Molecule.Analytics.PostHog do
  @behaviour Molecule.Analytics
  use GenServer
  require Logger

  @moduledoc """
  Supervised PostHog batches with retry/backoff, bounded queues, and keyword-mode parity.
  """
  @default_host "https://us.i.posthog.com"
  @default_group_type "company"
  @default_max_queue 10_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  def register_lifecycle(pid) when is_list(pid), do: :ok

  def register_lifecycle(pid),
    do:
      Molecule.Lifecycle.register(:shutdown, %{
        name: "posthog",
        timeout_ms: 12000,
        run: fn -> shutdown(pid) end
      })

  def shutdown(opts) when is_list(opts), do: :ok
  def shutdown(pid), do: GenServer.call(pid, :shutdown, :infinity)
  @impl Molecule.Analytics
  def reset(_), do: :ok
  @impl Molecule.Analytics
  def flush(opts) when is_list(opts), do: :ok
  def flush(pid), do: GenServer.call(pid, :flush, :infinity)

  defp env_or_default(opt_val, env_key, default) do
    case opt_val do
      v when is_binary(v) and v != "" ->
        v

      _ ->
        case System.get_env(env_key) do
          v when is_binary(v) and v != "" -> v
          _ -> default
        end
    end
  end

  defp warn_unconfigured_once do
    key = {:molecule_warned_unconfigured, :posthog}

    unless :persistent_term.get(key, false) do
      :persistent_term.put(key, true)
      Logger.warning("POSTHOG_API_KEY is not set; PostHog analytics calls are no-ops.")
    end
  end

  @impl GenServer
  def init(opts) do
    token = opts[:token] || opts[:api_key] || System.get_env("POSTHOG_API_KEY")

    options =
      opts
      |> Keyword.put(:token, token)
      |> Keyword.put(:host, env_or_default(opts[:host], "POSTHOG_HOST", @default_host))
      |> Keyword.put(
        :group_type,
        env_or_default(opts[:group_type], "POSTHOG_GROUP_TYPE", @default_group_type)
      )

    if token in [nil, ""], do: warn_unconfigured_once()
    {:ok, %{options: options, events: [], timer: nil, closed: false}}
  end

  @impl GenServer
  def handle_call(:group_type, _, s), do: {:reply, s.options[:group_type], s}
  def handle_call({:capture, _}, _, %{closed: true} = s), do: {:reply, :ok, s}

  def handle_call({:capture, event}, _, s) do
    if s.options[:token] in [nil, ""] do
      warn_unconfigured_once()
      {:reply, :ok, s}
    else
      interval = s.options[:flush_interval] || 10000
      timer = s.timer || if(interval > 0, do: :erlang.start_timer(interval, self(), :flush))
      max_q = s.options[:max_queue_size] || @default_max_queue
      events = [event | s.events]
      events = if length(events) > max_q, do: Enum.take(events, max_q), else: events
      s = %{s | events: events, timer: timer}

      if length(s.events) >= (s.options[:flush_at] || 20) do
        send(self(), :batch)
      end

      {:reply, :ok, s}
    end
  end

  def handle_call(op, _, s) when op in [:flush, :shutdown] do
    {result, s} = deliver(s)
    {:reply, result, %{s | closed: s.closed or op == :shutdown}}
  end

  @impl GenServer
  def handle_info({:timeout, t, :flush}, %{timer: t} = s), do: handle_info(:batch, s)
  def handle_info(:batch, s), do: {:noreply, elem(deliver(s), 1)}
  def handle_info(_, s), do: {:noreply, s}
  defp deliver(%{events: []} = s), do: {:ok, s}

  defp deliver(s) do
    if s.timer, do: Process.cancel_timer(s.timer)

    data = %{
      api_key: s.options[:token],
      batch: Enum.reverse(s.events),
      sent_at: DateTime.utc_now(:millisecond)
    }

    url = String.trim_trailing(s.options[:host], "/") <> "/batch/"
    retries = Keyword.get(s.options, :retries, 3)
    retry_delay = Keyword.get(s.options, :retry_delay_ms, 50)
    payload = :zlib.gzip(Jason.encode!(data))

    result = post_with_retries(s.options, url, payload, retries, retry_delay, 0)
    {result, %{s | timer: nil, events: []}}
  end

  defp post_with_retries(opts, url, payload, max_retries, base_delay, attempt) do
    case Molecule.Services.request(opts,
           method: :post,
           url: url,
           body: payload,
           headers: [{"content-encoding", "gzip"}, {"content-type", "application/json"}]
         ) do
      {:ok, _} ->
        :ok

      {:error, {:http, status}} when status in 400..499 and status != 429 ->
        {:error, {:http, status}}

      _error when attempt < max_retries ->
        if base_delay > 0, do: Process.sleep(base_delay * trunc(:math.pow(2, attempt)))
        post_with_retries(opts, url, payload, max_retries, base_delay, attempt + 1)

      error ->
        error
    end
  end

  @impl true
  def identify(opts, user) do
    base =
      %{}
      |> then(fn m -> if user[:email] != nil, do: Map.put(m, "email", user[:email]), else: m end)
      |> then(fn m -> if user[:name] != nil, do: Map.put(m, "name", user[:name]), else: m end)

    traits =
      (user[:traits] || %{})
      |> Enum.reject(fn {_, v} -> is_nil(v) end)
      |> Map.new(fn {k, v} -> {to_string(k), v} end)

    track(opts, %{
      name: "$identify",
      userId: user.userId,
      properties: %{"$set" => Map.merge(base, traits), "$set_once" => %{}}
    })
  end

  @impl true
  def page(opts, view) do
    fields =
      for {key, target} <- [
            url: "$current_url",
            path: "$pathname",
            referrer: "$referrer",
            name: "page_name",
            category: "page_category"
          ],
          v = view[key],
          into: %{},
          do: {target, v}

    track(
      opts,
      Map.merge(Map.delete(view, :timestamp), %{
        name: "$pageview",
        properties: Map.merge(fields, view[:properties] || %{})
      })
    )
  end

  @impl true
  def group(opts, id, traits) do
    kind =
      if is_list(opts),
        do: env_or_default(opts[:group_type], "POSTHOG_GROUP_TYPE", @default_group_type),
        else: GenServer.call(opts, :group_type)

    track(opts, %{
      name: "$groupidentify",
      userId: "$" <> kind <> "_" <> id,
      properties: %{"$group_type" => kind, "$group_key" => id, "$group_set" => traits || %{}}
    })
  end

  defp enriched_properties(event) do
    Map.merge(event[:properties] || %{}, %{
      "$is_server" => true,
      "$geoip_disable" => true,
      "$lib" => "molecule-elixir"
    })
  end

  @impl true
  def track(pid, %{name: name} = event) when not is_list(pid) do
    entry = %{
      event: name,
      properties: enriched_properties(event),
      distinct_id: event[:userId] || event[:anonymousId] || "anonymous",
      timestamp: event[:timestamp] || DateTime.utc_now(:millisecond),
      uuid: Ecto.UUID.generate()
    }

    GenServer.call(pid, {:capture, entry}, :infinity)
  end

  def track(opts, %{name: name} = event) do
    with {:ok, token} <- Molecule.Services.credential(opts, "POSTHOG_API_KEY") do
      body = %{
        api_key: token,
        event: name,
        distinct_id: event[:userId] || event[:anonymousId] || "anonymous",
        properties: enriched_properties(event),
        uuid: Ecto.UUID.generate()
      }

      body = if event[:timestamp], do: Map.put(body, :timestamp, event.timestamp), else: body
      host = env_or_default(opts[:host], "POSTHOG_HOST", @default_host)

      case Molecule.Services.request(opts,
             method: :post,
             url: String.trim_trailing(host, "/") <> "/capture/",
             json: body
           ) do
        {:ok, _} -> :ok
        error -> error
      end
    else
      {:error, :unconfigured} ->
        warn_unconfigured_once()
        :ok
    end
  end
end
