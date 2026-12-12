defmodule Molecule.Bond do
  @moduledoc """
  Supervised provider registry. Readers use protected ETS directly.
  The owner serializes mutations so strict registration is atomic.
  """
  use GenServer

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @impl true
  def init(opts) do
    :ets.new(__MODULE__, [:named_table, :protected, read_concurrency: true])

    for {type, provider} <- Keyword.get(opts, :singletons, []) do
      true = :ets.insert_new(__MODULE__, {{type, nil}, provider})
    end

    for {type, module, config} <- Keyword.get(opts, :providers, []) do
      true = :ets.insert_new(__MODULE__, {{type, nil}, {module, Keyword.fetch!(config, :name)}})
    end

    {:ok, Keyword.get(opts, :strict, false)}
  end

  def configure(opts), do: GenServer.call(__MODULE__, {:strict, Keyword.fetch!(opts, :strict)})
  def bond(type, provider), do: bond(type, nil, provider)

  def bond(type, name, provider) when is_binary(type) and (is_binary(name) or is_nil(name)) do
    case GenServer.call(__MODULE__, {:put, {type, name}, provider}) do
      :ok ->
        :ok

      :duplicate ->
        label = if name, do: type <> ":" <> name, else: type

        raise ArgumentError,
              "Provider '#{label}' is already bonded. Unbond first or disable strict mode."
    end
  end

  def get(type, name \\ nil), do: :ets.lookup_element(__MODULE__, {type, name}, 2, nil)
  def bonded?(type, name \\ nil), do: :ets.member(__MODULE__, {type, name})

  def get_all(type) do
    for {{^type, name}, provider} <- :ets.tab2list(__MODULE__),
        name != nil,
        into: %{},
        do: {name, provider}
  end

  def fetch!(type, name \\ nil) do
    case get(type, name) do
      nil when is_nil(name) ->
        raise ArgumentError,
              "No '#{type}' provider bonded. Bond one first using bond('#{type}', provider)."

      nil ->
        raise ArgumentError,
              "No '#{type}:#{name}' provider bonded. Bond one first using bond('#{type}', '#{name}', provider)."

      provider ->
        provider
    end
  end

  def unbond(type, name \\ nil), do: GenServer.call(__MODULE__, {:delete, {type, name}})
  def unbond_all(type) when is_binary(type), do: GenServer.call(__MODULE__, {:clear, type})
  def reset, do: GenServer.call(__MODULE__, :reset)

  @impl true
  def handle_call({:strict, value}, _, _) when is_boolean(value), do: {:reply, :ok, value}

  def handle_call({:put, {_, nil} = key, nil}, _, strict) do
    :ets.delete(__MODULE__, key)
    {:reply, :ok, strict}
  end

  def handle_call({:put, key, provider}, _, strict) do
    inserted =
      if strict,
        do: :ets.insert_new(__MODULE__, {key, provider}),
        else: :ets.insert(__MODULE__, {key, provider})

    {:reply, if(inserted, do: :ok, else: :duplicate), strict}
  end

  def handle_call({:delete, key}, _, strict),
    do: {:reply, :ets.take(__MODULE__, key) != [], strict}

  def handle_call({:clear, type}, _, strict) do
    :ets.match_delete(__MODULE__, {{type, :_}, :_})
    {:reply, :ok, strict}
  end

  def handle_call(:reset, _, strict) do
    :ets.delete_all_objects(__MODULE__)
    {:reply, :ok, strict}
  end
end
