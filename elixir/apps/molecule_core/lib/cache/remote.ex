defmodule Molecule.Cache.Remote do
  @moduledoc "Common batch and read-through operations for network caches."
  defmacro __using__(_) do
    quote do
      @behaviour Molecule.Cache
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

      defoverridable get_many: 2
    end
  end
end
