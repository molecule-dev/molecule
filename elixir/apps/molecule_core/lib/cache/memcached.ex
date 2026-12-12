defmodule Molecule.Cache.Memcached do
  @moduledoc "Memcached text client using Molecule's versioned key namespace."
  use GenServer, restart: :transient
  use Molecule.Cache.Remote
  @timeout 3000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))

  alias Molecule.Cache.Ketama

  def servers(opts) do
    explicit = Keyword.has_key?(opts, :host) or Keyword.has_key?(opts, :port)

    case opts[:servers] || if(!explicit, do: System.get_env("MEMCACHED_SERVERS")) do
      nil ->
        host = opts[:host] || System.get_env("MEMCACHED_HOST", "localhost")
        port = opts[:port] || System.get_env("MEMCACHED_PORT", "11211")
        ["#{host}:#{port}"]

      list when is_list(list) ->
        list

      text ->
        String.split(text, ",") |> Enum.map(&String.trim/1)
    end
  end

  @impl true
  def init(opts),
    do:
      {:ok,
       {Ketama.new(servers(opts)), validate!(Keyword.get(opts, :key_prefix, "molecule:"), 128)}}

  @impl true
  def get(server, key) do
    call(server, key, :get)
  rescue
    RuntimeError -> :miss
  end

  @impl true
  def has?(server, key), do: get(server, key) != :miss
  @impl true
  def delete(server, key) do
    call(server, key, :delete)
  rescue
    RuntimeError -> false
  end

  def invalidate_tag(server, tag) do
    call(server, tag, :invalidate)
  rescue
    RuntimeError -> :ok
  end

  def ping(server), do: call(server, "ping", :ping)
  def clear(server), do: call(server, "clear", :clear)
  def close(:default), do: close_default_provider()
  def close(server), do: GenServer.stop(server)

  @impl true
  def set(server, key, value, opts \\ []) do
    tags = Enum.map(opts[:tags] || [], &validate!(&1, 218))
    ttl = Keyword.get(opts, :ttl, 0)
    unless is_integer(ttl) and ttl >= 0, do: raise(ArgumentError, "invalid lifetime")
    lifetime = if ttl > 2_592_000, do: System.system_time(:second) + ttl, else: ttl
    call(server, key, {:set, Jason.encode!(value), lifetime, tags})
  end

  defp validate!(key, max_length) do
    if key == "" or byte_size(key) > max_length or Regex.match?(~r/[\x00-\x20\x7f]/, key),
      do: raise(ArgumentError, "invalid cache key")

    key
  end

  defp call(server, key, op) do
    validate!(key, 218)

    case GenServer.call(resolve(server), {key, op}, 15_000) do
      {:error, reason} -> raise "memcached: #{inspect(reason)}"
      result -> result
    end
  end

  @impl true
  def handle_call({key, op}, _, {ring, namespace} = state) do
    version_key = namespace <> "__version__"

    result =
      try do
        if op == :ping do
          read(ring, "__molecule_readiness_probe__")
          :ok
        else
          version = version(ring, version_key)
          perform(ring, namespace <> "v#{version}:", key, op, {version_key, version})
        end
      rescue
        _ -> {:error, :protocol_error}
      after
        for {_, fd} <- Process.delete(:cache_sockets) || %{}, do: :gen_tcp.close(fd)
      end

    {:reply, result, state}
  end

  defp socket(ring, key) do
    {host, port} = node = Ketama.select(ring, key)
    sockets = Process.get(:cache_sockets, %{})

    sockets[node] ||
      case :gen_tcp.connect(
             String.to_charlist(host),
             port,
             [:binary, active: false, packet: :line, send_timeout: @timeout],
             @timeout
           ) do
        {:ok, fd} ->
          Process.put(:cache_sockets, Map.put(sockets, node, fd))
          fd

        {:error, reason} ->
          raise "Memcached unavailable: #{reason}"
      end
  end

  defp version(ring, key) do
    case read(ring, key) do
      :miss ->
        if store(ring, "add", key, "1", 0) do
          1
        else
          {:ok, n} = read(ring, key)
          version_number(n)
        end

      {:ok, n} ->
        version_number(n)
    end
  end

  defp version_number(n) do
    case Integer.parse(n) do
      {v, _} when v > 0 -> v
      _ -> 1
    end
  end

  defp perform(ring, _, _, :clear, {version_key, version}) do
    socket = socket(ring, version_key)
    :ok = :gen_tcp.send(socket, ["incr ", version_key, " 1\r\n"])

    case :gen_tcp.recv(socket, 0, @timeout) do
      {:ok, "NOT_FOUND\r\n"} -> store(ring, "add", version_key, Integer.to_string(version + 1), 0)
      {:ok, reply} -> true = String.to_integer(String.trim(reply)) > 0
    end

    :ok
  end

  defp perform(socket, prefix, tag, :invalidate, _) do
    log = prefix <> "_tag:" <> tag

    for member <- lines(socket, log),
        String.starts_with?(member, prefix),
        do: request(socket, member, :delete)

    request(socket, log, :delete)
    :ok
  end

  defp perform(socket, prefix, key, :get, _), do: request(socket, prefix <> key, :get)

  defp perform(socket, prefix, key, op, _) do
    full = prefix <> key
    index = prefix <> "_tags:" <> key
    validate!(index, 250)

    case op do
      {:set, _, _, tags} -> Enum.each(tags, &validate!(prefix <> "_tag:" <> &1, 250))
      _ -> :ok
    end

    for tag <- lines(socket, index) do
      log = prefix <> "_tag:" <> tag

      case Enum.reject(lines(socket, log), &(&1 == full)) do
        [] -> request(socket, log, :delete)
        rest -> request(socket, log, {:set, Enum.join(rest, "\n") <> "\n", 0})
      end
    end

    request(socket, index, :delete)

    case op do
      :delete ->
        request(socket, full, :delete)

      {:set, value, ttl, tags} ->
        request(socket, full, {:set, value, ttl})

        for tag <- tags do
          log = prefix <> "_tag:" <> tag

          unless store(socket, "append", log, full <> "\n", 0) or
                   store(socket, "add", log, full <> "\n", 0) do
            true = store(socket, "append", log, full <> "\n", 0)
          end
        end

        if tags != [], do: request(socket, index, {:set, Enum.join(tags, "\n") <> "\n", ttl})
        :ok
    end
  end

  defp lines(socket, key) do
    case read(socket, key) do
      :miss -> []
      {:ok, raw} -> raw |> String.replace(<<92, 10>>, "\n") |> String.split("\n", trim: true)
    end
  end

  defp store(ring, command, key, value, ttl) do
    socket = socket(ring, key)
    value = String.replace(value, "\n", <<92, 10>>)
    validate!(key, 250)

    :ok =
      :gen_tcp.send(socket, ["#{command} #{key} 0 #{ttl} #{byte_size(value)}\r\n", value, "\r\n"])

    case :gen_tcp.recv(socket, 0, @timeout) do
      {:ok, "STORED\r\n"} -> true
      {:ok, "NOT_STORED\r\n"} -> false
    end
  end

  defp read(ring, key) do
    socket = socket(ring, key)
    validate!(key, 250)
    :ok = :gen_tcp.send(socket, ["get ", key, "\r\n"])

    case :gen_tcp.recv(socket, 0, @timeout) do
      {:ok, "END\r\n"} ->
        :miss

      {:ok, "VALUE " <> header} ->
        [^key, _, size] = String.split(header)
        len = String.to_integer(size)
        true = len in 0..1_048_576
        :ok = :inet.setopts(socket, packet: :raw)

        {:ok, <<value::binary-size(len), "\r\nEND\r\n">>} =
          :gen_tcp.recv(socket, len + 7, @timeout)

        :ok = :inet.setopts(socket, packet: :line)
        {:ok, value}
    end
  end

  defp request(socket, key, :get) do
    case read(socket, key) do
      :miss -> :miss
      {:ok, raw} -> {:ok, Molecule.Cache.decode(raw)}
    end
  end

  defp request(ring, key, :delete) do
    socket = socket(ring, key)
    validate!(key, 250)
    :ok = :gen_tcp.send(socket, ["delete ", key, "\r\n"])

    case :gen_tcp.recv(socket, 0, @timeout) do
      {:ok, "DELETED\r\n"} -> true
      {:ok, "NOT_FOUND\r\n"} -> false
    end
  end

  defp request(socket, key, {:set, value, ttl}) do
    true = store(socket, "set", key, value, ttl)
    :ok
  end
end
