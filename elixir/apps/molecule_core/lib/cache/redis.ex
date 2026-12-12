defmodule Molecule.Cache.Redis do
  @moduledoc "Redis cache using the JSON wire representation and tag sets of the npm provider."
  use Molecule.Cache.Remote
  use GenServer, restart: :transient

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  @impl true
  def init(opts) do
    prefix = Keyword.get(opts, :key_prefix, "molecule:")

    if prefix == "" or String.contains?(prefix, ["?", "*", "[", "\\"]),
      do: raise(ArgumentError, "Expected a literal Redis namespace")

    target = opts[:url] || Keyword.take(opts, [:host, :port, :password, :database, :ssl])

    with {:ok, pid} <- Redix.start_link(target) do
      {:ok, {pid, prefix}}
    end
  end

  @impl true
  def handle_call(:connection, _, state), do: {:reply, state, state}
  @impl true
  def terminate(_, {pid, _}), do: Redix.stop(pid)
  defp conn(server), do: GenServer.call(server, :connection)
  def close(server), do: GenServer.stop(server)

  def ping(server) do
    {pid, _} = conn(server)
    "PONG" = Redix.command!(pid, ["PING"])
    :ok
  end

  @impl true
  def get(server, key) do
    {pid, prefix} = conn(server)

    case Redix.command(pid, ["GET", prefix <> key]) do
      {:ok, value} when is_binary(value) -> {:ok, Molecule.Cache.decode(value)}
      _ -> :miss
    end
  end

  def get_many(_, []), do: %{}

  def get_many(server, keys) do
    {pid, prefix} = conn(server)

    case Redix.command(pid, ["MGET" | Enum.map(keys, &(prefix <> &1))]) do
      {:ok, values} ->
        for {key, v} <- Enum.zip(keys, values),
            is_binary(v),
            into: %{},
            do: {key, Molecule.Cache.decode(v)}

      _ ->
        %{}
    end
  end

  @impl true
  def has?(server, key) do
    {pid, prefix} = conn(server)
    Redix.command(pid, ["EXISTS", prefix <> key]) == {:ok, 1}
  end

  # Update the reverse index and tag sets together, even across concurrent writers.
  @replace """
  local prefix, key = ARGV[1], ARGV[2]
  local raw = redis.call('GET',KEYS[2])
  if raw then
    local ok, old = pcall(cjson.decode,raw)
    if ok and type(old) == 'table' then
      for _, tag in ipairs(old) do redis.call('SREM',prefix..'_tag:'..tag,key) end
    end
    redis.call('DEL',KEYS[2])
  end
  if #ARGV == 2 then return redis.call('DEL',KEYS[1]) end
  redis.call('SET',KEYS[1],ARGV[3])
  local ttl = tonumber(ARGV[4])
  if ttl > 0 then redis.call('EXPIRE',KEYS[1],ttl) end
  if ARGV[5] ~= '[]' then
    for _, tag in ipairs(cjson.decode(ARGV[5])) do redis.call('SADD',prefix..'_tag:'..tag,key) end
    redis.call('SET',KEYS[2],ARGV[5])
    if ttl > 0 then redis.call('EXPIRE',KEYS[2],ttl) end
  end
  return 1
  """
  defp replace(server, key, args) do
    {pid, prefix} = conn(server)

    Redix.command!(pid, [
      "EVAL",
      @replace,
      "2",
      prefix <> key,
      prefix <> "_tags:" <> key,
      prefix,
      key | args
    ])
  end

  @impl true
  def set(server, key, value, opts \\ []) do
    ttl = opts[:ttl] || 0
    tags = opts[:tags] || []

    unless is_integer(ttl) and ttl >= 0 and Enum.all?(tags, &is_binary/1),
      do: raise(ArgumentError, "Invalid Redis cache options")

    1 = replace(server, key, [Jason.encode!(value), Integer.to_string(ttl), Jason.encode!(tags)])
    :ok
  end

  @impl true
  def delete(server, key), do: replace(server, key, []) == 1

  def invalidate_tag(server, tag) do
    {pid, prefix} = conn(server)
    index = prefix <> "_tag:" <> tag
    delete_many(server, Redix.command!(pid, ["SMEMBERS", index]))
    Redix.command!(pid, ["DEL", index])
    :ok
  end

  def clear(server) do
    {pid, prefix} = conn(server)
    scan(pid, prefix, "0")
  end

  defp scan(pid, prefix, cursor) do
    [next, keys] = Redix.command!(pid, ["SCAN", cursor, "MATCH", prefix <> "*", "COUNT", "200"])
    keys |> Enum.chunk_every(500) |> Enum.each(&Redix.command!(pid, ["UNLINK" | &1]))
    if next == "0", do: :ok, else: scan(pid, prefix, next)
  end
end
