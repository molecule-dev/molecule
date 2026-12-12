defmodule Molecule.Cache.Memory do
  @moduledoc "Process-local bounded LRU with monotonic expiration and tag invalidation."
  use GenServer
  @behaviour Molecule.Cache

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))

  @impl true
  def init(opts) do
    state = %{
      data: %{},
      limit: Keyword.get(opts, :max_size, 1000),
      ttl: opts[:default_ttl],
      interval: Keyword.get(opts, :cleanup_interval, 60_000),
      sequence: 0
    }

    schedule(state.interval)
    {:ok, state}
  end

  defp schedule(ms) when ms > 0, do: Process.send_after(self(), :cleanup, ms)
  defp schedule(_), do: :ok
  defp now, do: System.monotonic_time(:millisecond)
  defp expired?(entry, time), do: entry.expires != nil and entry.expires <= time

  @impl true
  def get(server, key), do: GenServer.call(server, {:lookup, key, true})
  @impl true
  def has?(server, key), do: GenServer.call(server, {:lookup, key, false}) != :miss
  @impl true
  def set(server, key, value, opts \\ []), do: GenServer.call(server, {:set, key, value, opts})
  @impl true
  def delete(server, key), do: GenServer.call(server, {:delete, key})
  def invalidate_tag(server, tag), do: GenServer.call(server, {:tag, tag})
  def clear(server), do: GenServer.call(server, :clear)
  def close(server), do: GenServer.call(server, :close)

  def get_many(server, keys),
    do: for(key <- keys, {:ok, value} <- [get(server, key)], into: %{}, do: {key, value})

  def set_many(server, pairs, opts \\ []),
    do: Enum.each(pairs, fn {key, value} -> set(server, key, value, opts) end)

  def delete_many(server, keys), do: Enum.count(keys, &delete(server, &1))

  @impl true
  def get_or_set(server, key, factory, opts \\ []) do
    case get(server, key) do
      {:ok, value} ->
        value

      :miss ->
        value = factory.()
        :ok = set(server, key, value, opts)
        value
    end
  end

  @impl true
  def handle_call({:lookup, key, touch}, _, state) do
    entry = state.data[key]

    cond do
      is_nil(entry) or expired?(entry, now()) ->
        {:reply, :miss, %{state | data: Map.delete(state.data, key)}}

      touch ->
        {:reply, {:ok, entry.value}, insert(state, key, entry)}

      true ->
        {:reply, {:ok, entry.value}, state}
    end
  end

  def handle_call({:set, key, value, opts}, _, state) do
    ttl = Keyword.get(opts, :ttl, state.ttl)
    expires = if ttl != nil and ttl != 0, do: now() + ttl * 1000
    data = Map.delete(state.data, key)

    data =
      if map_size(data) >= state.limit and map_size(data) > 0 do
        {oldest, _} = Enum.min_by(data, fn {_, entry} -> entry.order end)
        Map.delete(data, oldest)
      else
        data
      end

    entry = %{value: value, tags: Keyword.get(opts, :tags, []), expires: expires, order: 0}
    {:reply, :ok, insert(%{state | data: data}, key, entry)}
  end

  def handle_call({:delete, key}, _, state) do
    {:reply, Map.has_key?(state.data, key), %{state | data: Map.delete(state.data, key)}}
  end

  def handle_call({:tag, tag}, _, state) do
    {:reply, :ok, %{state | data: Map.reject(state.data, fn {_, entry} -> tag in entry.tags end)}}
  end

  def handle_call(:clear, _, state), do: {:reply, :ok, %{state | data: %{}}}
  def handle_call(:close, _, state), do: {:reply, :ok, %{state | data: %{}, interval: 0}}

  @impl true
  def handle_info(:cleanup, state) do
    schedule(state.interval)
    time = now()

    {:noreply,
     %{state | data: Map.reject(state.data, fn {_, entry} -> expired?(entry, time) end)}}
  end

  defp insert(state, key, entry) do
    sequence = state.sequence + 1
    %{state | sequence: sequence, data: Map.put(state.data, key, %{entry | order: sequence})}
  end
end
