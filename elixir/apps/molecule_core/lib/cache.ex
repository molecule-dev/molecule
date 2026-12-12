defmodule Molecule.Cache do
  @moduledoc "Cache contract. A provider is a module paired with its supervised process."
  alias Molecule.Bond

  @callback get(GenServer.server(), String.t()) :: {:ok, term()} | :miss
  @callback set(GenServer.server(), String.t(), term(), keyword()) :: :ok
  @callback delete(GenServer.server(), String.t()) :: boolean()
  @callback has?(GenServer.server(), String.t()) :: boolean()
  @callback get_or_set(GenServer.server(), String.t(), (-> term()), keyword()) :: term()
  @optional_callbacks get_or_set: 4

  def set_provider(module, server), do: Bond.bond("cache", {module, server})
  def has_provider?, do: Bond.bonded?("cache")

  def provider! do
    Bond.get("cache") ||
      raise ArgumentError, "Cache provider not configured. Call setProvider() first."
  end

  def get(key) do
    {module, server} = provider!()
    module.get(server, key)
  end

  def set(key, value, options \\ []) do
    {module, server} = provider!()
    module.set(server, key, value, options)
  end

  def delete(key) do
    {module, server} = provider!()
    module.delete(server, key)
  end

  def has?(key) do
    {module, server} = provider!()
    module.has?(server, key)
  end

  def get_or_set(key, factory, options \\ []) do
    {module, server} = provider!()

    if function_exported?(module, :get_or_set, 4) do
      module.get_or_set(server, key, factory, options)
    else
      case module.get(server, key) do
        {:ok, value} ->
          value

        :miss ->
          value = factory.()
          :ok = module.set(server, key, value, options)
          value
      end
    end
  end

  @doc false
  def decode(raw) do
    Jason.decode!(raw)
  rescue
    Jason.DecodeError -> raw
  end
end
