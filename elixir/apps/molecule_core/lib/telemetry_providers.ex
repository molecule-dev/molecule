defmodule Molecule.Analytics.Mixpanel do
  @behaviour Molecule.Analytics
  @impl true
  def flush(_), do: :ok

  defp endpoint(opts, path) do
    protocol = opts[:protocol] || "https"
    host = opts[:host] || "api.mixpanel.com"
    protocol <> "://" <> host <> "/" <> path
  end

  @impl true
  def identify(opts, user) do
    set =
      Map.merge(%{"$email" => user[:email], "$name" => user[:name]}, user[:traits] || %{})
      |> Map.reject(fn {_, v} -> is_nil(v) end)

    update(opts, "engage", %{"$distinct_id" => user.userId, "$set" => set})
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
    update(opts, "groups", %{
      "$group_key" => opts[:group_type] || System.get_env("MIXPANEL_GROUP_TYPE", "company"),
      "$group_id" => id,
      "$set" => traits || %{}
    })
  end

  defp update(opts, path, fields) do
    with {:ok, token} <- Molecule.Services.credential(opts, "MIXPANEL_TOKEN") do
      case Molecule.Services.request(opts,
             method: :post,
             url: endpoint(opts, path),
             json: [Map.put(fields, "$token", token)]
           ) do
        {:ok, result} when result in [1, "1"] -> :ok
        {:ok, _} -> {:error, :rejected}
        error -> error
      end
    else
      {:error, :unconfigured} -> :ok
    end
  end

  @impl true
  def track(opts, %{name: name} = event) do
    with {:ok, token} <- Molecule.Services.credential(opts, "MIXPANEL_TOKEN") do
      base = %{"distinct_id" => event[:userId] || event[:anonymousId]}

      base =
        if event[:timestamp],
          do: Map.put(base, "time", DateTime.to_unix(event.timestamp)),
          else: base

      props =
        base
        |> Map.reject(fn {_, v} -> is_nil(v) end)
        |> Map.merge(Map.new(event[:properties] || %{}, fn {k, v} -> {to_string(k), v} end))
        |> Map.put("token", token)
        |> Map.put("mp_lib", "elixir")

      case Molecule.Services.request(opts,
             method: :post,
             url: endpoint(opts, "track"),
             json: [%{event: name, properties: props}]
           ) do
        {:ok, result} when result in [1, "1"] -> :ok
        {:ok, _} -> {:error, :rejected}
        error -> error
      end
    else
      {:error, :unconfigured} -> :ok
    end
  end
end

defmodule Molecule.Analytics.PostHog do
  @behaviour Molecule.Analytics
  use GenServer

  @moduledoc """
  Supervised PostHog batches. The keyword transport also supports synchronous
  delivery to /capture/ when immediate acknowledgement is needed.
  """
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  def register_lifecycle(pid) when is_list(pid), do: :ok

  def register_lifecycle(pid),
    do:
      Molecule.Lifecycle.register(:shutdown, %{
        name: "posthog",
        timeout_ms: 12000,
        run: fn -> shutdown(pid) end
      })

  def shutdown(pid), do: GenServer.call(pid, :shutdown, :infinity)
  @impl Molecule.Analytics
  def reset(_), do: :ok
  @impl Molecule.Analytics
  def flush(opts) when is_list(opts), do: :ok
  def flush(pid), do: GenServer.call(pid, :flush, :infinity)
  @impl GenServer
  def init(opts) do
    options =
      opts
      |> Keyword.put_new(:token, opts[:api_key] || System.get_env("POSTHOG_API_KEY"))
      |> Keyword.put_new(:host, System.get_env("POSTHOG_HOST", "https://us.i.posthog.com"))
      |> Keyword.put_new(:group_type, System.get_env("POSTHOG_GROUP_TYPE", "company"))

    {:ok, %{options: options, events: [], timer: nil, closed: false}}
  end

  @impl GenServer
  def handle_call(:group_type, _, s), do: {:reply, s.options[:group_type], s}
  def handle_call({:capture, _}, _, %{closed: true} = s), do: {:reply, :ok, s}

  def handle_call({:capture, event}, _, s) do
    if s.options[:token] in [nil, ""] do
      {:reply, :ok, s}
    else
      interval = s.options[:flush_interval] || 10000
      timer = s.timer || if(interval > 0, do: :erlang.start_timer(interval, self(), :flush))
      s = %{s | events: [event | s.events], timer: timer}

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

    result =
      case Molecule.Services.request(s.options,
             method: :post,
             url: url,
             body: :zlib.gzip(Jason.encode!(data)),
             headers: [{"content-encoding", "gzip"}, {"content-type", "application/json"}]
           ) do
        {:ok, _} -> :ok
        error -> error
      end

    {result, %{s | timer: nil, events: []}}
  end

  @impl true
  def identify(opts, user) do
    set =
      Map.merge(
        Map.new(Map.take(user, [:email, :name]), fn {k, v} -> {to_string(k), v} end),
        user[:traits] || %{}
      )

    track(opts, %{
      name: "$identify",
      userId: user.userId,
      properties: %{"$set" => set, "$set_once" => %{}}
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
        do: opts[:group_type] || System.get_env("POSTHOG_GROUP_TYPE", "company"),
        else: GenServer.call(opts, :group_type)

    track(opts, %{
      name: "$groupidentify",
      userId: "$" <> kind <> "_" <> id,
      properties: %{"$group_type" => kind, "$group_key" => id, "$group_set" => traits || %{}}
    })
  end

  @impl true
  def track(pid, %{name: name} = event) when not is_list(pid) do
    props =
      Map.merge(event[:properties] || %{}, %{
        "$is_server" => true,
        "$geoip_disable" => true,
        "$lib" => "molecule-elixir"
      })

    entry = %{
      event: name,
      properties: props,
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
        properties: Map.get(event, :properties, %{})
      }

      body = if event[:timestamp], do: Map.put(body, :timestamp, event.timestamp), else: body
      host = opts[:host] || System.get_env("POSTHOG_HOST", "https://us.i.posthog.com")

      case Molecule.Services.request(opts,
             method: :post,
             url: String.trim_trailing(host, "/") <> "/capture/",
             json: body
           ) do
        {:ok, _} -> :ok
        error -> error
      end
    else
      {:error, :unconfigured} -> :ok
    end
  end
end
