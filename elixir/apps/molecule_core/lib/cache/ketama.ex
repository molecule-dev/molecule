defmodule Molecule.Cache.Ketama do
  @moduledoc "Memcached's MD5 continuum. The conventional port is omitted when hashing node names."
  def new(servers) do
    nodes =
      for address <- servers do
        case URI.new("memcache://" <> address) do
          {:ok, %URI{host: host, port: port, userinfo: nil, path: nil}}
          when is_binary(host) and host != "" and (is_nil(port) or port in 1..65535) ->
            {host, port || 11211}

          _ ->
            raise ArgumentError, "Invalid Memcached endpoint"
        end
      end

    case nodes do
      [] ->
        raise ArgumentError, "Expected at least one Memcached server"

      [single] ->
        single

      _ ->
        points =
          for {host, port} = node <- nodes,
              i <- 0..39,
              name = if(port == 11211, do: host, else: "#{host}:#{port}"),
              <<hash::little-32 <- :crypto.hash(:md5, "#{name}-#{i}")>>,
              do: {hash, node}

        points |> Enum.sort() |> List.to_tuple()
    end
  end

  def select({host, port}, _) when is_binary(host), do: {host, port}

  def select(ring, key) do
    <<hash::little-32, _::binary>> = :crypto.hash(:md5, key)
    find(ring, hash, 0, tuple_size(ring))
  end

  defp find(ring, _, pos, pos), do: elem(elem(ring, rem(pos, tuple_size(ring))), 1)

  defp find(ring, hash, low, high) do
    mid = div(low + high, 2)
    {value, _} = elem(ring, mid)
    if hash <= value, do: find(ring, hash, low, mid), else: find(ring, hash, mid + 1, high)
  end
end
