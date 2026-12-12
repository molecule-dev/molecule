defmodule Molecule.Secrets.Vault do
  @moduledoc "Molecule vault with scoped reads, denial-aware fallback and a bounded per-provider cache."
  @behaviour Molecule.Secrets
  use Agent
  alias Molecule.Analytics

  defmodule AccessDenied do
    defexception [:message]
  end

  def name, do: "molecule"

  def start_link(opts) do
    config =
      [
        token: opts[:token] || System.get_env("MOLECULE_VAULT_TOKEN"),
        app_id: opts[:app_id] || System.get_env("MOLECULE_APP_ID"),
        url:
          opts[:vault_url] || System.get_env("MOLECULE_VAULT_URL") ||
            "https://api.molecule.dev/v1/vault",
        ttl: opts[:cache_ttl] || 60000,
        stale: Keyword.get(opts, :stale_while_error, true)
      ] ++ Keyword.take(opts, [:plug])

    Agent.start_link(
      fn ->
        %{
          config: config,
          epoch: 0,
          revision: 0,
          denial: nil,
          blocked: false,
          cache: %{},
          order: []
        }
      end,
      Keyword.take(opts, [:name])
    )
  end

  defp fail(op, e) do
    Analytics.track_bond_failure(%{bond: "secrets-molecule", operation: op, error: e})
    raise e
  end

  defp fail_message(op, msg), do: fail(op, RuntimeError.exception(msg))
  defp invalidate(s), do: %{s | revision: s.revision + 1, cache: %{}, order: []}

  defp request(pid, s, op, suffix, method, data) do
    config = s.config

    if config[:token] in [nil, ""],
      do:
        fail_message(
          op,
          "Molecule vault token not configured. Set MOLECULE_VAULT_TOKEN or pass token option."
        )

    headers = [{"content-type", "application/json"}]

    headers =
      if config[:app_id] in [nil, ""],
        do: headers,
        else: [{"x-molecule-app-id", config[:app_id]} | headers]

    args =
      [
        url: config[:url] <> "/secrets" <> suffix,
        method: method,
        auth: {:bearer, config[:token]},
        headers: headers,
        redirect: false,
        retry: false,
        decode_body: false,
        receive_timeout: 10000
      ] ++ Keyword.take(config, [:plug])

    args = if data, do: Keyword.put(args, :body, Jason.encode!(data)), else: args

    case Req.request(Molecule.Services.connection(args)) do
      {:ok, %{status: status, body: body}} when status in 200..299 ->
        denied =
          Agent.get_and_update(pid, fn state ->
            if s.epoch != state.epoch do
              {state.denial, state}
            else
              state = if method == :get, do: state, else: invalidate(state)
              {nil, %{state | blocked: false}}
            end
          end)

        if denied, do: raise(denied)
        body

      {:ok, %{status: code}} when code in [401, 403] ->
        error = AccessDenied.exception("Molecule vault error: #{code}")

        Agent.update(pid, fn state ->
          %{invalidate(state) | epoch: state.epoch + 1, denial: error, blocked: true}
        end)

        fail(op, error)

      {:ok, %{status: code}} when code not in 300..399 ->
        fail_message(op, "Molecule vault error: #{code}")

      _ ->
        fail_message(op, "Molecule vault network request failed.")
    end
  end

  defp decode(body, op, keys) do
    case Jason.decode(body) do
      {:ok, data} when is_map(data) ->
        for key <- keys, into: %{} do
          if Map.has_key?(data, key) and not is_binary(data[key]),
            do: fail_message(op, "Molecule vault returned an invalid secret value.")

          {key, data[key]}
        end

      {:ok, _} ->
        fail_message(op, "Molecule vault returned an invalid secret map.")

      _ ->
        fail_message(op, "Molecule vault returned invalid JSON.")
    end
  end

  defp store(s, key, value, now) do
    order = List.delete(s.order, key) ++ [key]
    cache = Map.put(s.cache, key, {value, now})

    if length(order) > 1024,
      do: %{s | order: tl(order), cache: Map.delete(cache, hd(order))},
      else: %{s | order: order, cache: cache}
  end

  defp cached(cache, keys) do
    Map.new(keys, fn k ->
      case Map.fetch(cache, k) do
        {:ok, {v, _}} -> {k, v}
        :error -> {k, System.get_env(k)}
      end
    end)
  end

  defp fetch(pid, keys, op) do
    now = System.monotonic_time(:millisecond)
    s = Agent.get(pid, & &1)

    fresh =
      Enum.all?(keys, fn key ->
        case s.cache[key] do
          nil -> false
          {_, at} -> now - at < s.config[:ttl]
        end
      end)

    if fresh do
      cached(s.cache, keys)
    else
      try do
        query =
          URI.encode_query([{"keys", Enum.join(keys, ",")}])
          |> String.replace("~", "%7E")
          |> String.replace("%2A", "*")

        data = request(pid, s, op, "?" <> query, :get, nil) |> decode(op, keys)

        denied =
          Agent.get_and_update(pid, fn current ->
            cond do
              current.epoch != s.epoch ->
                {current.denial, current}

              current.revision != s.revision ->
                {nil, current}

              true ->
                {nil, Enum.reduce(keys, current, fn k, acc -> store(acc, k, data[k], now) end)}
            end
          end)

        if denied, do: raise(denied)
        data
      rescue
        e in [AccessDenied, RuntimeError, Req.TransportError] ->
          current = Agent.get(pid, & &1)

          cond do
            current.blocked or current.epoch != s.epoch ->
              raise current.denial

            s.config[:stale] and Enum.any?(keys, &Map.has_key?(current.cache, &1)) ->
              cached(current.cache, keys)

            op == "syncToEnv" ->
              raise e

            true ->
              cached(%{}, keys)
          end
      end
    end
  end

  @impl true
  def get(pid, key), do: fetch(pid, [key], "get")[key]
  @impl true
  def get_many(pid, keys), do: fetch(pid, keys, "getMany")
  @impl true
  def sync_to_env(pid, keys) do
    for {k, v} <- fetch(pid, keys, "syncToEnv"), is_binary(v), do: System.put_env(k, v)
    :ok
  rescue
    _ -> :ok
  end

  def available?(pid) do
    request(pid, Agent.get(pid, & &1), "isAvailable", "", :get, nil)
    true
  rescue
    _ -> false
  end

  def set(pid, key, value), do: update(pid, key, "set", :put, %{value: value})
  def delete(pid, key), do: update(pid, key, "delete", :delete, nil)

  defp update(pid, key, op, method, data) do
    if key in [nil, "", ".", ".."], do: raise(ArgumentError, "Invalid vault secret key.")
    suffix = "/" <> URI.encode(key, &(URI.char_unreserved?(&1) or &1 in ~c"!*'()"))
    request(pid, Agent.get(pid, & &1), op, suffix, method, data)
    :ok
  end
end
