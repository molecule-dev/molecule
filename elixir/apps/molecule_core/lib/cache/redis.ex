defmodule Molecule.Cache.Redis do
  @moduledoc "Redis cache using the JSON wire representation and tag sets of the npm provider."
  use Molecule.Cache.Remote
  use GenServer, restart: :transient

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))

  def target(opts) do
    explicit = Enum.any?([:host, :port, :password, :database, :db], &Keyword.has_key?(opts, &1))
    url = opts[:url] || if(!explicit, do: System.get_env("REDIS_URL"))

    if url not in [nil, ""] do
      url
    else
      [
        host: opts[:host] || System.get_env("REDIS_HOST", "localhost"),
        port: opts[:port] || String.to_integer(System.get_env("REDIS_PORT", "6379")),
        password: opts[:password] || System.get_env("REDIS_PASSWORD"),
        database: opts[:database] || opts[:db] || 0
      ]
      |> Keyword.merge(Keyword.take(opts, [:ssl, :username]))
      |> Enum.reject(fn {_, v} -> is_nil(v) end)
    end
  end

  def create_client(opts \\ []), do: Redix.start_link(target(opts))
  @impl true
  def init(opts) do
    prefix = Keyword.get(opts, :key_prefix, "molecule:")

    if prefix == "" or String.contains?(prefix, ["?", "*", "[", "\\"]),
      do: raise(ArgumentError, "Expected a literal Redis namespace")

    with {:ok, pid} <- create_client(opts) do
      retries =
        if Keyword.get(opts, :enable_offline_queue, true),
          do: Keyword.get(opts, :max_retries_per_request, 20),
          else: 0

      {:ok, {{pid, retries, opts[:command_timeout] || :infinity}, prefix}}
    end
  end

  @impl true
  def handle_call(:connection, _, state), do: {:reply, state, state}
  @impl true
  def terminate(_, {{pid, _, _}, _}), do: Redix.stop(pid)
  defp conn(server), do: GenServer.call(resolve(server), :connection)
  def close(:default), do: close_default_provider()
  def close(server), do: GenServer.stop(server)

  # Retry commands rejected before dispatch. An in-flight disconnect can have
  # committed a write, so it must never be replayed automatically.
  defp command({pid, retries, timeout}, args) do
    deadline =
      if timeout == :infinity, do: :infinity, else: System.monotonic_time(:millisecond) + timeout

    dispatch(pid, args, retries, deadline, 1)
  end

  defp command!(conn, args) do
    case command(conn, args) do
      {:ok, value} -> value
      {:error, e} -> raise e
    end
  end

  defp dispatch(pid, args, retries, deadline, attempt) do
    remaining =
      if deadline == :infinity,
        do: :infinity,
        else: max(0, deadline - System.monotonic_time(:millisecond))

    case Redix.command(pid, args, timeout: remaining) do
      {:error, %Redix.ConnectionError{reason: :closed}}
      when attempt <= retries and remaining > 0 ->
        Process.sleep(min(remaining, min(2000, attempt * 50)))
        dispatch(pid, args, retries, deadline, attempt + 1)

      result ->
        result
    end
  end

  def ping(server) do
    {pid, _} = conn(server)
    "PONG" = command!(pid, ["PING"])
    :ok
  end

  @impl true
  def get(server, key) do
    {pid, prefix} = conn(server)

    case command(pid, ["GET", prefix <> key]) do
      {:ok, value} when is_binary(value) -> {:ok, Molecule.Cache.decode(value)}
      _ -> :miss
    end
  end

  def get_many(_, []), do: %{}

  def get_many(server, keys) do
    {pid, prefix} = conn(server)

    case command(pid, ["MGET" | Enum.map(keys, &(prefix <> &1))]) do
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
    command(pid, ["EXISTS", prefix <> key]) == {:ok, 1}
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

    command!(pid, [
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
    delete_many(server, command!(pid, ["SMEMBERS", index]))
    command!(pid, ["DEL", index])
    :ok
  end

  def clear(server) do
    {pid, prefix} = conn(server)
    scan(pid, prefix, "0")
  end

  defp scan(pid, prefix, cursor) do
    [next, keys] = command!(pid, ["SCAN", cursor, "MATCH", prefix <> "*", "COUNT", "200"])
    keys |> Enum.chunk_every(500) |> Enum.each(&command!(pid, ["UNLINK" | &1]))
    if next == "0", do: :ok, else: scan(pid, prefix, next)
  end
end
