defmodule Molecule.ProxyAgent do
  @moduledoc "Environment proxy selection and reusable, separately supervised Finch pools."
  use Agent
  @derive {Inspect, only: [:protocol, :keep_alive]}
  defstruct [:protocol, :keep_alive, :id, :proxy]
  @finch Molecule.ProxyAgent.Pools
  def start_link(_), do: Agent.start_link(fn -> {%{}, MapSet.new()} end, name: __MODULE__)

  defp env(vars, key) do
    for k <- [key, String.upcase(key)], v = vars[k], v not in [nil, ""], do: v
  end

  def get_proxy_url(url, vars \\ System.get_env()) do
    uri = URI.parse(url)

    with scheme when is_binary(scheme) <- uri.scheme,
         host when host not in [nil, ""] <- uri.host,
         false <- bypass?(host, uri.port || 0, List.first(env(vars, "no_proxy")) || ""),
         proxy when is_binary(proxy) <-
           List.first(env(vars, scheme <> "_proxy") ++ env(vars, "all_proxy")) do
      if String.contains?(proxy, "://"), do: proxy, else: scheme <> "://" <> proxy
    else
      _ -> nil
    end
  end

  defp bypass?(host, port, no_proxy) do
    host = String.downcase(host)
    host = if String.contains?(host, ":"), do: "[" <> host <> "]", else: host

    no_proxy
    |> String.downcase()
    |> String.split(~r/[,\s]+/, trim: true)
    |> Enum.any?(fn rule ->
      {pattern, scope} =
        case Regex.run(~r/^(.+):(\d+)$/, rule) do
          [_, name, n] -> {name, String.to_integer(n)}
          _ -> {rule, 0}
        end

      (scope == 0 or scope == port) and
        case pattern do
          "*" <> suffix -> String.ends_with?(host, suffix)
          "." <> _ -> String.ends_with?(host, pattern)
          _ -> host == pattern
        end
    end)
  end

  def should_proxy?(url, vars \\ System.get_env()), do: not is_nil(get_proxy_url(url, vars))

  def get_proxy_agent(url, opts \\ []) do
    if proxy = get_proxy_url(url, Keyword.get_lazy(opts, :env, &System.get_env/0)) do
      protocol = if String.starts_with?(url, "https:"), do: :https, else: :http
      keep = Keyword.get(opts, :keep_alive, true)
      key = {proxy, protocol, keep}

      Agent.get_and_update(__MODULE__, fn {agents, pools} ->
        agent =
          agents[key] ||
            %__MODULE__{id: make_ref(), protocol: protocol, keep_alive: keep, proxy: proxy}

        {agent, {Map.put(agents, key, agent), pools}}
      end)
    end
  end

  def get_proxy_agents(url, opts \\ []) do
    case get_proxy_agent(url, opts) do
      nil -> nil
      %{protocol: :https} = agent -> %{httpsAgent: agent}
      agent -> %{httpAgent: agent}
    end
  end

  def reset_proxy_agents do
    Agent.update(__MODULE__, fn {_, pools} ->
      for pool <- pools, do: Finch.stop_pool(@finch, pool)
      {%{}, MapSet.new()}
    end)
  end

  defp options(proxy) do
    uri = URI.parse(proxy)

    scheme =
      case uri.scheme do
        "http" -> :http
        "https" -> :https
        _ -> raise ArgumentError, "Unsupported proxy scheme"
      end

    unless uri.host && uri.port, do: raise(ArgumentError, "Invalid proxy endpoint")

    tls =
      case System.get_env("SSL_CERT_FILE") do
        nil -> []
        file -> [cacertfile: String.to_charlist(file)]
      end

    opts = [proxy: {scheme, uri.host, uri.port, []}, transport_opts: tls]

    if uri.userinfo do
      header = "Basic " <> Base.encode64(URI.decode(uri.userinfo))
      Keyword.put(opts, :proxy_headers, [{"proxy-authorization", header}])
    else
      opts
    end
  end

  def connect(request, opts \\ []) do
    url = request[:url]

    if agent = get_proxy_agent(url, opts) do
      pool = Finch.Pool.new(url, tag: agent.id)
      connection = options(agent.proxy)

      config =
        [conn_opts: connection] ++ if(agent.keep_alive, do: [], else: [conn_max_idle_time: 0])

      :ok = Finch.start_pool(@finch, pool, config)
      Agent.update(__MODULE__, fn {agents, pools} -> {agents, MapSet.put(pools, pool)} end)
      Keyword.put(request, :finch, name: @finch, pool_tag: agent.id)
    else
      request
    end
  end
end
