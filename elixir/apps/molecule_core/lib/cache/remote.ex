defmodule Molecule.Cache.Remote do
  @moduledoc "Common batch and read-through operations for network caches."
  defmacro __using__(_) do
    quote do
      @behaviour Molecule.Cache
      @default Module.concat(__MODULE__, Default)
      def default_provider, do: {__MODULE__, :default}
      def default_provider_created?, do: is_pid(Process.whereis(@default))

      def close_default_provider do
        if pid = Process.whereis(@default), do: close(pid), else: :ok
      end

      defp resolve(:default) do
        Process.whereis(@default) ||
          case DynamicSupervisor.start_child(
                 Molecule.Cache.Defaults,
                 {__MODULE__, [name: @default]}
               ) do
            {:ok, pid} -> pid
            {:error, {:already_started, pid}} -> pid
            {:error, reason} -> raise "Cannot start default cache: #{inspect(reason)}"
          end
      end

      defp resolve(server), do: server

      def register_lifecycle(server \\ :default) do
        alias Molecule.Lifecycle
        label = Module.split(__MODULE__) |> List.last()

        ready =
          Lifecycle.register(:readiness, %{
            name: "cache",
            critical: false,
            timeout_ms: 1000,
            description: label <> " answers a cache read",
            check: fn -> ping(server) end
          })

        stop =
          Lifecycle.register(:shutdown, %{
            name: "cache",
            order: 20,
            timeout_ms: 5000,
            run: fn ->
              cond do
                server == :default -> close_default_provider()
                GenServer.whereis(server) != nil -> close(server)
                true -> :ok
              end
            end
          })

        fn ->
          ready.()
          stop.()
        end
      end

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
