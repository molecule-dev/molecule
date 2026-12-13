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

    for {type, name, provider} <- Keyword.get(opts, :named, []) do
      true = is_binary(name) and name != ""
      true = :ets.insert_new(__MODULE__, {{type, name}, provider})
      remember(type, name)

      if :ets.insert_new(__MODULE__, {{type, nil}, provider}),
        do: :ets.insert(__MODULE__, {{type, :promoted}, true})
    end

    {:ok, %{strict: Keyword.get(opts, :strict, false), verbose: false, expected: []}}
  end

  def configure(opts) do
    opts = Map.take(Map.new(opts), [:strict, :verbose])

    unless Enum.all?(Map.values(opts), &is_boolean/1),
      do: raise(ArgumentError, "expected boolean flags")

    GenServer.call(__MODULE__, {:configure, opts})
  end

  def config, do: GenServer.call(__MODULE__, :config)
  def expect(type) when is_binary(type), do: GenServer.call(__MODULE__, {:expect, type})
  def unexpect(type) when is_binary(type), do: GenServer.call(__MODULE__, {:unexpect, type})

  def validate! do
    case GenServer.call(__MODULE__, :validate) do
      [] -> :ok
      problems -> raise ArgumentError, Enum.join(problems, " ")
    end
  end

  def get_analytics do
    Map.new([:identify, :track, :page], fn op ->
      {op, fn event -> dispatch("analytics", op, [event], fn -> :ok end) end}
    end)
  end

  @priorities ~w(trace debug info warn error silent)
  def get_logger do
    Map.new([:trace, :debug, :info, :warn, :error], fn level ->
      {level,
       fn args ->
         dispatch("logger", level, List.wrap(args), fn -> console(level, List.wrap(args)) end)
       end}
    end)
  end

  defp dispatch(type, op, args, fallback) do
    case get(type) do
      value when value in [nil, :console] -> fallback.()
      sink when is_function(sink, 2) -> sink.(op, args)
      {mod, opts} -> apply(mod, op, [opts | args])
      mod when is_atom(mod) -> apply(mod, op, args)
      callbacks -> apply(Map.fetch!(callbacks, op), args)
    end
  end

  defp console(level, args) do
    minimum = System.get_env("LOG_LEVEL", "info") |> String.downcase()
    threshold = Enum.find_index(@priorities, &(&1 == minimum)) || 2
    console(level, args, threshold)
  end

  @doc false
  def console(level, args, threshold) do
    if Enum.find_index(@priorities, &(&1 == Atom.to_string(level))) >= threshold do
      device = if level in [:warn, :error, :trace], do: :stderr, else: :stdio

      IO.puts(
        device,
        Enum.map_join(args, " ", fn x -> if is_binary(x), do: x, else: inspect(x) end)
      )
    end

    :ok
  end

  def bond(type, provider), do: bond(type, nil, provider)

  def bond(type, name, provider) when is_binary(type) and (is_binary(name) or is_nil(name)) do
    register(type, name, provider, :put)
  end

  def bond_named(type, name, provider) when is_binary(type) and is_binary(name),
    do: register(type, name, provider, :promote)

  def promoted?(type), do: :ets.member(__MODULE__, {type, :promoted})

  defp register(type, name, provider, mode) do
    case GenServer.call(__MODULE__, {mode, {type, name}, provider}) do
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

  @doc "Take a consistent snapshot in registration order, including replacements."
  def entries(type), do: GenServer.call(__MODULE__, {:entries, type})

  defp remember(type, name) do
    names = get(type, :order) || []
    unless name in names, do: :ets.insert(__MODULE__, {{type, :order}, names ++ [name]})
  end

  def get_all(type) do
    for {{^type, name}, provider} <- :ets.tab2list(__MODULE__),
        is_binary(name),
        into: %{},
        do: {name, provider}
  end

  def fetch!(type, name \\ nil) do
    case get(type, name) do
      v when v in [nil, false, 0, 0.0, ""] and is_nil(name) ->
        raise ArgumentError,
              "No '#{type}' provider bonded. Bond one first using bond('#{type}', provider)."

      v when v in [nil, false, 0, 0.0, ""] ->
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
  def handle_call({:entries, type}, _, state) do
    pairs = Enum.map(get(type, :order) || [], fn name -> {name, get(type, name)} end)
    {:reply, pairs, state}
  end

  def handle_call({:configure, opts}, _, state), do: {:reply, :ok, Map.merge(state, opts)}
  def handle_call(:config, _, state), do: {:reply, Map.delete(state, :expected), state}

  def handle_call({:expect, type}, _, state),
    do: {:reply, :ok, %{state | expected: Enum.uniq(state.expected ++ [type])}}

  def handle_call({:unexpect, type}, _, state),
    do: {:reply, :ok, %{state | expected: List.delete(state.expected, type)}}

  def handle_call(:validate, _, state) do
    {missing, named} =
      state.expected |> Enum.reject(&bonded?/1) |> Enum.split_with(&(map_size(get_all(&1)) == 0))

    problems = [
      if(missing != [],
        do:
          "Missing required bond providers: #{Enum.join(missing, ", ")}. Wire them in setupBonds() before starting the server."
      ),
      if(named != [],
        do:
          "Bond types expected as singletons but bonded ONLY as named providers: " <>
            "#{Enum.join(named, ", ")}. These ARE wired — the bug is the expectBond() " <>
            "call in the core package for each type, which no setupBonds() wiring can " <>
            "satisfy. Either drop that expectBond() (if the category is named and/or " <>
            "optional) or have its setProvider promote a provider to the singleton."
      )
    ]

    {:reply, Enum.reject(problems, &is_nil/1), state}
  end

  def handle_call({:promote, {type, _} = key, provider}, from, state) do
    result = handle_call({:put, key, provider}, from, state)

    if result == {:reply, :ok, state} and not bonded?(type) do
      :ets.insert(__MODULE__, [{{type, nil}, provider}, {{type, :promoted}, true}])
    end

    result
  end

  def handle_call({:put, {type, nil} = key, nil}, _, state) do
    :ets.delete(__MODULE__, {type, :promoted})
    :ets.delete(__MODULE__, key)
    {:reply, :ok, state}
  end

  def handle_call({:put, key, provider}, _, state) do
    inserted =
      if state.strict,
        do: :ets.insert_new(__MODULE__, {key, provider}),
        else: :ets.insert(__MODULE__, {key, provider})

    if inserted and is_binary(elem(key, 1)), do: remember(elem(key, 0), elem(key, 1))
    if inserted and is_nil(elem(key, 1)), do: :ets.delete(__MODULE__, {elem(key, 0), :promoted})
    {:reply, if(inserted, do: :ok, else: :duplicate), state}
  end

  def handle_call({:delete, {type, name} = key}, _, state) do
    if is_nil(name), do: :ets.delete(__MODULE__, {type, :promoted})

    if is_binary(name) and bonded?(type, name),
      do: :ets.insert(__MODULE__, {{type, :order}, List.delete(get(type, :order) || [], name)})

    {:reply, :ets.take(__MODULE__, key) != [], state}
  end

  def handle_call({:clear, type}, _, state) do
    :ets.match_delete(__MODULE__, {{type, :_}, :_})
    {:reply, :ok, state}
  end

  def handle_call(:reset, _, state) do
    :ets.delete_all_objects(__MODULE__)
    {:reply, :ok, state}
  end
end
