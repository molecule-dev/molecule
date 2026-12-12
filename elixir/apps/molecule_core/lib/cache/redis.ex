defmodule Molecule.Cache.Redis do
  @moduledoc "Redis cache using the JSON wire representation of the npm provider."
  @behaviour Molecule.Cache

  def child_spec(opts) do
    Redix.child_spec({Keyword.fetch!(opts, :url), Keyword.take(opts, [:name])})
  end

  @impl true
  def get(server, key) do
    case Redix.command!(server, ["GET", "molecule:" <> key]) do
      nil -> :miss
      raw -> {:ok, Molecule.Cache.decode(raw)}
    end
  end

  @impl true
  def set(server, key, value, opts \\ []) do
    if opts[:tags] not in [nil, []],
      do: raise(ArgumentError, "Redis tag support is not configured")

    expiry =
      case opts[:ttl] do
        nil -> []
        0 -> []
        seconds when is_integer(seconds) and seconds > 0 -> ["EX", Integer.to_string(seconds)]
      end

    "OK" =
      Redix.command!(
        server,
        ["SET", "molecule:" <> key, Jason.encode!(value)] ++ expiry
      )

    :ok
  end

  @impl true
  def delete(server, key), do: Redix.command!(server, ["DEL", "molecule:" <> key]) == 1
  @impl true
  def has?(server, key), do: Redix.command!(server, ["EXISTS", "molecule:" <> key]) == 1
end
