defmodule Molecule.Cache.Memcached do
  @moduledoc "Memcached text client using Molecule's versioned key namespace, 30s version cache, persistent per-node sockets, and multi-get."
  use GenServer, restart: :transient
  use Molecule.Cache.Remote
  require Logger

  @default_timeout 3000
  @default_version_ttl_ms 0
  @default_max_value 67_108_864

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
  def init(opts) do
    state = %{
      ring: Ketama.new(servers(opts)),
      namespace: validate!(Keyword.get(opts, :key_prefix, "molecule:"), 128),
      timeout: Keyword.get(opts, :timeout, @default_timeout),
      version_ttl_ms: Keyword.get(opts, :version_ttl_ms, @default_version_ttl_ms),
      max_value: Keyword.get(opts, :max_value, @default_max_value),
      version_cache: nil,
      sockets: %{}
    }

    {:ok, state}
  end

  @impl true
  def terminate(_reason, state) do
    for {_, fd} <- state.sockets, do: :gen_tcp.close(fd)
    :ok
  end

  @impl true
  def get(server, key) do
    call(server, key, :get)
  rescue
    e ->
      Logger.warning("Memcached get failed for #{key}: #{Exception.message(e)}")
      :miss
  catch
    :exit, reason ->
      Logger.warning("Memcached get exited for #{key}: #{inspect(reason)}")
      :miss
  end

  def get_many(server, keys) when is_list(keys) do
    Enum.each(keys, &validate!(&1, 218))

    if keys == [] do
      %{}
    else
      case GenServer.call(resolve(server), {:get_many, keys}, 15_000) do
        {:error, reason} ->
          Logger.warning("Memcached get_many failed: #{inspect(reason)}")
          %{}

        result ->
          result
      end
    end
  catch
    :exit, reason ->
      Logger.warning("Memcached get_many exited: #{inspect(reason)}")
      %{}
  end

  @impl true
  def has?(server, key), do: get(server, key) != :miss

  @impl true
  def delete(server, key) do
    call(server, key, :delete)
  rescue
    e ->
      Logger.warning("Memcached delete failed for #{key}: #{Exception.message(e)}")
      false
  catch
    :exit, reason ->
      Logger.warning("Memcached delete exited for #{key}: #{inspect(reason)}")
      false
  end

  def invalidate_tag(server, tag) do
    call(server, tag, :invalidate)
  rescue
    e ->
      Logger.warning("Memcached invalidate_tag failed for #{tag}: #{Exception.message(e)}")
      :ok
  catch
    :exit, reason ->
      Logger.warning("Memcached invalidate_tag exited for #{tag}: #{inspect(reason)}")
      :ok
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
  def handle_call({:get_many, keys}, _, state) do
    version_key = state.namespace <> "__version__"

    {result, next_state} =
      try do
        {ver, state} = cached_version(state, version_key)
        prefix = state.namespace <> "v#{ver}:"
        full_by_key = Map.new(keys, fn k -> {prefix <> k, k} end)
        groups = Enum.group_by(Map.keys(full_by_key), &Ketama.select(state.ring, &1))

        {found, state} =
          Enum.reduce(groups, {%{}, state}, fn {node, node_keys}, {acc, st} ->
            {raw_map, st} = read_many_on_node(st, node, node_keys)

            decoded =
              Enum.reduce(raw_map, acc, fn {fk, raw}, m ->
                case Map.get(full_by_key, fk) do
                  nil -> m
                  orig -> Map.put(m, orig, Molecule.Cache.decode(raw))
                end
              end)

            {decoded, st}
          end)

        {found, state}
      rescue
        _ -> {{:error, :protocol_error}, drop_all_sockets(state)}
      end

    {:reply, result, next_state}
  end

  def handle_call({key, op}, _, state) do
    version_key = state.namespace <> "__version__"

    {result, next_state} =
      try do
        if op == :ping do
          {_val, st} = read(state, "__molecule_readiness_probe__")
          {:ok, st}
        else
          {ver, st} = cached_version(state, version_key)
          perform(st, st.namespace <> "v#{ver}:", key, op, {version_key, ver})
        end
      rescue
        _ -> {{:error, :protocol_error}, drop_all_sockets(state)}
      end

    {:reply, result, next_state}
  end

  defp drop_all_sockets(state) do
    for {_, fd} <- state.sockets, do: :gen_tcp.close(fd)
    %{state | sockets: %{}}
  end

  defp drop_socket(state, node) do
    case Map.pop(state.sockets, node) do
      {nil, _} ->
        state

      {fd, rest} ->
        :gen_tcp.close(fd)
        %{state | sockets: rest}
    end
  end

  defp ensure_socket(state, node) do
    case Map.get(state.sockets, node) do
      fd when is_port(fd) ->
        {fd, state}

      nil ->
        {host, port} = node

        case :gen_tcp.connect(
               String.to_charlist(host),
               port,
               [:binary, active: false, packet: :line, send_timeout: state.timeout],
               state.timeout
             ) do
          {:ok, fd} ->
            {fd, put_in(state.sockets[node], fd)}

          {:error, reason} ->
            raise "Memcached unavailable: #{reason}"
        end
    end
  end

  defp with_node_socket(state, node, fun) do
    {fd, state} = ensure_socket(state, node)

    try do
      fun.(fd, state)
    rescue
      _ ->
        # Reconnect once on stale/closed persistent socket
        state = drop_socket(state, node)
        {fd2, state} = ensure_socket(state, node)
        fun.(fd2, state)
    end
  end

  defp cached_version(state, version_key) do
    now = System.monotonic_time(:millisecond)

    case state.version_cache do
      {ver, fetched_at}
      when state.version_ttl_ms > 0 and now - fetched_at < state.version_ttl_ms ->
        {ver, state}

      _ ->
        {ver, st} = fetch_version(state, version_key)
        {ver, %{st | version_cache: {ver, now}}}
    end
  end

  defp fetch_version(state, key) do
    case read(state, key) do
      {:miss, st} ->
        case store(st, "add", key, "1", 0) do
          {true, st2} ->
            {1, st2}

          {false, st2} ->
            case read(st2, key) do
              {{:ok, n}, st3} -> {version_number(n), st3}
              {_, st3} -> {1, st3}
            end
        end

      {{:ok, n}, st} ->
        {version_number(n), st}
    end
  rescue
    e ->
      Logger.warning("Memcached version read failed, falling back to 1: #{Exception.message(e)}")
      {1, state}
  end

  defp version_number(n) do
    case Integer.parse(String.trim(n)) do
      {v, _} when v > 0 -> v
      _ -> 1
    end
  end

  defp perform(state, _, _, :clear, {version_key, version}) do
    node = Ketama.select(state.ring, version_key)

    {new_ver, st} =
      with_node_socket(state, node, fn fd, st ->
        :ok = :gen_tcp.send(fd, ["incr ", version_key, " 1\r\n"])

        case :gen_tcp.recv(fd, 0, st.timeout) do
          {:ok, "NOT_FOUND\r\n"} ->
            next = version + 1
            {_ok, st2} = store(st, "add", version_key, Integer.to_string(next), 0)
            {next, st2}

          {:ok, reply} ->
            v = String.to_integer(String.trim(reply))
            true = v > 0
            {v, st}
        end
      end)

    now = System.monotonic_time(:millisecond)
    {:ok, %{st | version_cache: {new_ver, now}}}
  end

  defp perform(state, prefix, tag, :invalidate, _) do
    log = prefix <> "_tag:" <> tag
    {members, st} = lines(state, log)

    st =
      Enum.reduce(members, st, fn member, acc ->
        if String.starts_with?(member, prefix) do
          {_deleted, acc2} = request(acc, member, :delete)
          acc2
        else
          acc
        end
      end)

    {_deleted, st} = request(st, log, :delete)
    {:ok, st}
  end

  defp perform(state, prefix, key, :get, _), do: request(state, prefix <> key, :get)

  defp perform(state, prefix, key, op, _) do
    full = prefix <> key
    index = prefix <> "_tags:" <> key
    validate!(index, 250)

    case op do
      {:set, _, _, tags} -> Enum.each(tags, &validate!(prefix <> "_tag:" <> &1, 250))
      _ -> :ok
    end

    {existing_tags, st} = lines(state, index)

    st =
      Enum.reduce(existing_tags, st, fn tag, acc ->
        log = prefix <> "_tag:" <> tag
        {log_lines, acc2} = lines(acc, log)

        case Enum.reject(log_lines, &(&1 == full)) do
          [] ->
            {_, acc3} = request(acc2, log, :delete)
            acc3

          rest ->
            {_, acc3} = request(acc2, log, {:set, Enum.join(rest, "\n") <> "\n", 0})
            acc3
        end
      end)

    {_, st} = request(st, index, :delete)

    case op do
      :delete ->
        request(st, full, :delete)

      {:set, value, ttl, tags} ->
        {:ok, st} = request(st, full, {:set, value, ttl})

        st =
          Enum.reduce(tags, st, fn tag, acc ->
            log = prefix <> "_tag:" <> tag
            {ok1, acc1} = store(acc, "append", log, full <> "\n", 0)

            if ok1 do
              acc1
            else
              {ok2, acc2} = store(acc1, "add", log, full <> "\n", 0)

              if ok2 do
                acc2
              else
                {true, acc3} = store(acc2, "append", log, full <> "\n", 0)
                acc3
              end
            end
          end)

        st =
          if tags != [] do
            {:ok, st2} = request(st, index, {:set, Enum.join(tags, "\n") <> "\n", ttl})
            st2
          else
            st
          end

        {:ok, st}
    end
  end

  defp lines(state, key) do
    case read(state, key) do
      {:miss, st} -> {[], st}
      {{:ok, raw}, st} -> {String.split(raw, "\n", trim: true), st}
    end
  end

  defp escape_wire(value) do
    value
    |> String.replace("\r", <<92, 13>>)
    |> String.replace("\n", <<92, 10>>)
  end

  defp unescape_wire(value) do
    value
    |> String.replace(<<92, 10>>, "\n")
    |> String.replace(<<92, 13>>, "\r")
  end

  defp store(state, command, key, value, ttl) do
    validate!(key, 250)
    wire = escape_wire(value)
    node = Ketama.select(state.ring, key)

    with_node_socket(state, node, fn fd, st ->
      :ok =
        :gen_tcp.send(fd, ["#{command} #{key} 0 #{ttl} #{byte_size(wire)}\r\n", wire, "\r\n"])

      case :gen_tcp.recv(fd, 0, st.timeout) do
        {:ok, "STORED\r\n"} -> {true, st}
        {:ok, "NOT_STORED\r\n"} -> {false, st}
      end
    end)
  end

  defp read(state, key) do
    validate!(key, 250)
    node = Ketama.select(state.ring, key)

    with_node_socket(state, node, fn fd, st ->
      :ok = :gen_tcp.send(fd, ["get ", key, "\r\n"])

      case :gen_tcp.recv(fd, 0, st.timeout) do
        {:ok, "END\r\n"} ->
          {:miss, st}

        {:ok, "VALUE " <> header} ->
          [^key, _, size] = String.split(header)
          len = String.to_integer(size)
          true = len >= 0 and len <= st.max_value
          :ok = :inet.setopts(fd, packet: :raw)

          {:ok, <<value::binary-size(len), "\r\nEND\r\n">>} =
            :gen_tcp.recv(fd, len + 7, st.timeout)

          :ok = :inet.setopts(fd, packet: :line)
          {{:ok, unescape_wire(value)}, st}
      end
    end)
  end

  defp read_many_on_node(state, node, keys) do
    Enum.each(keys, &validate!(&1, 250))

    with_node_socket(state, node, fn fd, st ->
      :ok = :gen_tcp.send(fd, ["get ", Enum.join(keys, " "), "\r\n"])
      {collect_multi(fd, st, %{}), st}
    end)
  end

  defp collect_multi(fd, st, acc) do
    case :gen_tcp.recv(fd, 0, st.timeout) do
      {:ok, "END\r\n"} ->
        acc

      {:ok, "VALUE " <> header} ->
        [key, _, size] = String.split(header)
        len = String.to_integer(size)
        true = len >= 0 and len <= st.max_value
        :ok = :inet.setopts(fd, packet: :raw)
        {:ok, <<value::binary-size(len), "\r\n">>} = :gen_tcp.recv(fd, len + 2, st.timeout)
        :ok = :inet.setopts(fd, packet: :line)
        collect_multi(fd, st, Map.put(acc, key, unescape_wire(value)))
    end
  end

  defp request(state, key, :get) do
    case read(state, key) do
      {:miss, st} -> {:miss, st}
      {{:ok, raw}, st} -> {{:ok, Molecule.Cache.decode(raw)}, st}
    end
  end

  defp request(state, key, :delete) do
    validate!(key, 250)
    node = Ketama.select(state.ring, key)

    with_node_socket(state, node, fn fd, st ->
      :ok = :gen_tcp.send(fd, ["delete ", key, "\r\n"])

      case :gen_tcp.recv(fd, 0, st.timeout) do
        {:ok, "DELETED\r\n"} -> {true, st}
        {:ok, "NOT_FOUND\r\n"} -> {false, st}
      end
    end)
  end

  defp request(state, key, {:set, value, ttl}) do
    {true, st} = store(state, "set", key, value, ttl)
    {:ok, st}
  end
end
