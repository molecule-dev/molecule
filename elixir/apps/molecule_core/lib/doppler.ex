defmodule Molecule.Secrets.Doppler do
  @moduledoc "Doppler secret map with per-provider TTL and invalidation on denied access."
  use Agent
  require Logger
  @behaviour Molecule.Secrets
  @url "https://api.doppler.com/v3/configs/config/secrets"
  defmodule AccessDenied do
    defexception [:message]
  end

  def name, do: "doppler"

  def start_link(opts) do
    fallback =
      not Regex.match?(~r/^(false|0|no|off)$/i, System.get_env("DOPPLER_FALLBACK_TO_ENV", ""))

    opts =
      opts
      |> Keyword.put_new(:token, System.get_env("DOPPLER_TOKEN"))
      |> Keyword.put_new(:fallback_to_env, fallback)
      |> Keyword.put_new(:cache_ttl, 60000)

    Agent.start_link(
      fn -> %{opts: opts, cache: nil, revision: 0, denial: nil, blocked: false} end,
      Keyword.take(opts, [:name])
    )
  end

  defp server(opts) when is_list(opts) do
    identity =
      :crypto.hash(
        :sha256,
        :erlang.term_to_binary(
          {opts, opts[:token] || System.get_env("DOPPLER_TOKEN"),
           System.get_env("DOPPLER_FALLBACK_TO_ENV")}
        )
      )

    name = {:via, Registry, {__MODULE__.Registry, identity}}

    case GenServer.whereis(name) do
      nil ->
        case DynamicSupervisor.start_child(
               __MODULE__.Supervisor,
               {__MODULE__, Keyword.put(opts, :name, name)}
             ) do
          {:ok, pid} -> pid
          {:error, {:already_started, pid}} -> pid
        end

      pid ->
        pid
    end
  end

  defp server(pid), do: pid

  defp invalidate(s), do: %{s | revision: s.revision + 1, cache: nil}

  defp fail(op, e) do
    Molecule.Analytics.track_bond_failure(%{bond: "secrets-doppler", operation: op, error: e})
    raise e
  end

  defp failure(pid, s, op, message) do
    latest = Agent.get(pid, & &1)

    if latest.blocked or s.denial != latest.denial do
      fail(op, elem(latest.denial, 1))
    else
      fail(op, RuntimeError.exception(message))
    end
  end

  defp request(pid, s, op, data) do
    opts = s.opts

    if opts[:token] in [nil, ""],
      do:
        fail(
          op,
          RuntimeError.exception(
            "Doppler token not configured. Set DOPPLER_TOKEN or pass token option."
          )
        )

    scope = for k <- [:project, :config], opts[k] not in [nil, ""], do: {k, opts[k]}

    action =
      if data do
        [method: :post, url: @url, body: Jason.encode!(Map.put(Map.new(scope), :secrets, data))]
      else
        [
          method: :get,
          url: @url <> "/download?" <> Molecule.Lookup.query([{:format, "json"} | scope])
        ]
      end

    args =
      action ++
        [
          auth: {:bearer, opts[:token]},
          headers: [{"content-type", "application/json"}],
          redirect: false,
          retry: false,
          decode_body: false,
          receive_timeout: 10000
        ] ++ Keyword.take(opts, [:plug])

    case Req.request(Molecule.Services.connection(args)) do
      {:ok, %{status: status, body: body}} when status in 200..299 ->
        denial =
          Agent.get_and_update(pid, fn state ->
            if state.denial != s.denial do
              {state.denial, state}
            else
              state = if data, do: invalidate(state), else: state
              {nil, %{state | blocked: false}}
            end
          end)

        if denial, do: raise(elem(denial, 1))
        body

      {:ok, %{status: status}} when status in [401, 403] ->
        error = AccessDenied.exception("Doppler API error: #{status}")

        Agent.update(pid, fn state ->
          %{invalidate(state) | blocked: true, denial: {make_ref(), error}}
        end)

        fail(op, error)

      {:ok, %{status: status}} when status not in 300..399 ->
        failure(pid, s, op, "Doppler API error: #{status}")

      _ ->
        failure(pid, s, op, "Doppler network request failed.")
    end
  end

  defp fetch(pid, op) do
    s = Agent.get(pid, & &1)
    now = System.monotonic_time(:millisecond)

    if op != "isAvailable" and s.cache != nil and now - s.cache.at < s.opts[:cache_ttl] do
      s.cache.data
    else
      body = request(pid, s, op, nil)

      with {:ok, data} when is_map(data) <- Jason.decode(body),
           true <- Enum.all?(data, fn {_, v} -> is_binary(v) end) do
        denial =
          Agent.get_and_update(pid, fn state ->
            cond do
              state.denial != s.denial ->
                {state.denial, state}

              state.revision != s.revision ->
                {nil, state}

              true ->
                {nil, %{state | cache: %{data: data, at: System.monotonic_time(:millisecond)}}}
            end
          end)

        if denial, do: raise(elem(denial, 1))
        data
      else
        _ -> failure(pid, s, op, "Doppler returned an invalid secret map.")
      end
    end
  end

  defp read(pid, op, keys) do
    data = fetch(pid, op)
    Map.new(keys, &{&1, data[&1]})
  rescue
    e in RuntimeError ->
      if Agent.get(pid, & &1.opts[:fallback_to_env]) do
        Logger.error(
          "Doppler #{op} failed, falling back to environment values which may be stale"
        )

        Map.new(keys, &{&1, System.get_env(&1)})
      else
        Logger.error("Doppler #{op} failed and fallbackToEnv is disabled.")
        reraise e, __STACKTRACE__
      end
  end

  @impl true
  def get(provider, key), do: read(server(provider), "get", [key])[key]
  @impl true
  def get_many(provider, keys), do: read(server(provider), "getMany", keys)
  @impl true
  def sync_to_env(provider, keys) do
    data = fetch(server(provider), "syncToEnv")
    System.put_env(Map.take(data, keys))
  rescue
    _ -> Logger.warning("Failed to sync secrets from Doppler")
  end

  def available?(provider) do
    fetch(server(provider), "isAvailable")
    true
  rescue
    _ -> false
  end

  def set(provider, key, value), do: update(server(provider), "set", key, value)
  def delete(provider, key), do: update(server(provider), "delete", key, "")

  defp update(pid, op, key, value) do
    request(pid, Agent.get(pid, & &1), op, %{key => value})
    :ok
  end
end
