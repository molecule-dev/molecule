defmodule Molecule.Cache.Memcached do
  @moduledoc "Memcached text client using Molecule's versioned key namespace."
  use GenServer, restart: :transient
  use Molecule.Cache.Remote
  @timeout 3000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))

  @impl true
  def init(opts),
    do:
      {:ok,
       {String.to_charlist(Keyword.get(opts, :host, "127.0.0.1")),
        Keyword.get(opts, :port, 11211),
        validate!(Keyword.get(opts, :key_prefix, "molecule:"), 128)}}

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

  def invalidate_tag(server, tag), do: call(server, tag, :invalidate)
  def ping(server), do: call(server, "ping", :ping)
  def clear(server), do: call(server, "clear", :clear)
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

    case GenServer.call(server, {key, op}, 15_000) do
      {:error, reason} -> raise "memcached: #{inspect(reason)}"
      result -> result
    end
  end

  @impl true
  def handle_call({key, op}, _, {host, port, namespace} = state) do
    result =
      with {:ok, socket} <-
             :gen_tcp.connect(
               host,
               port,
               [:binary, active: false, packet: :line, send_timeout: @timeout],
               @timeout
             ) do
        try do
          version_key = namespace <> "__version__"

          version =
            case read(socket, version_key) do
              :miss ->
                :ok = :gen_tcp.send(socket, "add #{version_key} 0 0 1\r\n1\r\n")
                {:ok, reply} = :gen_tcp.recv(socket, 0, @timeout)
                true = reply in ["STORED\r\n", "NOT_STORED\r\n"]
                {:ok, n} = read(socket, version_key)
                String.to_integer(n)

              {:ok, n} ->
                String.to_integer(n)
            end

          perform(socket, namespace <> "v#{version}:", key, op, version_key)
        rescue
          _ -> {:error, :protocol_error}
        after
          :gen_tcp.close(socket)
        end
      end

    {:reply, result, state}
  end

  defp perform(socket, _, _, :clear, version_key) do
    :ok = :gen_tcp.send(socket, ["incr ", version_key, " 1\r\n"])
    {:ok, reply} = :gen_tcp.recv(socket, 0, @timeout)
    true = String.to_integer(String.trim(reply)) > 0
    :ok
  end

  defp perform(_, _, _, :ping, _), do: :ok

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

  defp store(socket, command, key, value, ttl) do
    value = String.replace(value, "\n", <<92, 10>>)
    validate!(key, 250)

    :ok =
      :gen_tcp.send(socket, ["#{command} #{key} 0 #{ttl} #{byte_size(value)}\r\n", value, "\r\n"])

    case :gen_tcp.recv(socket, 0, @timeout) do
      {:ok, "STORED\r\n"} -> true
      {:ok, "NOT_STORED\r\n"} -> false
    end
  end

  defp read(socket, key) do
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

  defp request(socket, key, :delete) do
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
