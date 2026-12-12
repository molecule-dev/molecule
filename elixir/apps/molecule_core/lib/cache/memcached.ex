defmodule Molecule.Cache.Memcached do
  @moduledoc "Memcached text client using Molecule's versioned key namespace."
  use GenServer
  @behaviour Molecule.Cache
  @timeout 3000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))

  @impl true
  def init(opts),
    do:
      {:ok,
       {String.to_charlist(Keyword.get(opts, :host, "127.0.0.1")),
        Keyword.get(opts, :port, 11211)}}

  @impl true
  def get(server, key), do: call(server, key, :get)
  @impl true
  def has?(server, key), do: get(server, key) != :miss
  @impl true
  def delete(server, key), do: call(server, key, :delete)

  @impl true
  def set(server, key, value, opts \\ []) do
    if opts[:tags] not in [nil, []],
      do: raise(ArgumentError, "Memcached tag support is not configured")

    ttl = Keyword.get(opts, :ttl, 0)
    unless is_integer(ttl) and ttl >= 0, do: raise(ArgumentError, "invalid lifetime")
    lifetime = if ttl > 2_592_000, do: System.system_time(:second) + ttl, else: ttl
    call(server, key, {:set, Jason.encode!(value), lifetime})
  end

  defp call(server, key, op) do
    if key == "" or byte_size(key) > 218 or Regex.match?(~r/[\x00-\x20\x7f]/, key),
      do: raise(ArgumentError, "invalid cache key")

    case GenServer.call(server, {key, op}, 15_000) do
      {:error, reason} -> raise "memcached: #{inspect(reason)}"
      result -> result
    end
  end

  @impl true
  def handle_call({key, op}, _, {host, port} = state) do
    result =
      with {:ok, socket} <-
             :gen_tcp.connect(
               host,
               port,
               [:binary, active: false, packet: :line, send_timeout: @timeout],
               @timeout
             ) do
        try do
          version =
            case read(socket, "molecule:__version__") do
              :miss ->
                :ok = :gen_tcp.send(socket, "add molecule:__version__ 0 0 1\r\n1\r\n")
                {:ok, reply} = :gen_tcp.recv(socket, 0, @timeout)
                true = reply in ["STORED\r\n", "NOT_STORED\r\n"]
                {:ok, n} = read(socket, "molecule:__version__")
                String.to_integer(n)

              {:ok, n} ->
                String.to_integer(n)
            end

          request(socket, "molecule:v#{version}:#{key}", op)
        rescue
          _ -> {:error, :protocol_error}
        after
          :gen_tcp.close(socket)
        end
      end

    {:reply, result, state}
  end

  defp read(socket, key) do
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
    :ok = :gen_tcp.send(socket, ["delete ", key, "\r\n"])

    case :gen_tcp.recv(socket, 0, @timeout) do
      {:ok, "DELETED\r\n"} -> true
      {:ok, "NOT_FOUND\r\n"} -> false
    end
  end

  defp request(socket, key, {:set, value, ttl}) do
    :ok = :gen_tcp.send(socket, ["set #{key} 0 #{ttl} #{byte_size(value)}\r\n", value, "\r\n"])
    {:ok, "STORED\r\n"} = :gen_tcp.recv(socket, 0, @timeout)
    :ok
  end
end
