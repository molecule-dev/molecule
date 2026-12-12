defmodule Molecule.ErrorTracking do
  @moduledoc "Best-effort error reporting with an optional provider."
  alias Molecule.Bond
  @callback capture_exception(term(), term(), map()) :: String.t() | nil
  @callback capture_message(term(), String.t(), String.t(), map()) :: String.t() | nil
  @callback set_user(term(), map() | nil) :: term()
  @callback flush(term(), integer() | nil) :: boolean()
  @optional_callbacks set_user: 2, flush: 2
  def set_provider(provider), do: Bond.bond("error-tracking", provider)
  def get_optional_provider, do: Bond.get("error-tracking")
  def has_provider?, do: Bond.bonded?("error-tracking")

  def get_provider,
    do:
      get_optional_provider() ||
        raise(
          ArgumentError,
          "Error tracking provider not configured. Bond one first using bond('error-tracking', provider)."
        )

  def capture_exception(error, context \\ %{}),
    do:
      dispatch(
        :capture_exception,
        [error, context],
        nil,
        "captureException failed — the report was not delivered"
      )

  def capture_message(msg, level \\ "info", context \\ %{}),
    do:
      dispatch(
        :capture_message,
        [msg, level, context],
        nil,
        "captureMessage failed — the report was not delivered"
      )

  def set_user(user) do
    dispatch(:set_user, [user], nil, "setUser failed — user scoping was not applied")
    :ok
  end

  def flush(timeout \\ nil),
    do: dispatch(:flush, [timeout], true, "flush failed — buffered reports may be lost")

  defp dispatch(op, args, default, warning) do
    with {mod, opts} <- get_optional_provider(),
         true <- Code.ensure_loaded?(mod) and function_exported?(mod, op, length(args) + 1) do
      apply(mod, op, [opts | args])
    else
      _ -> default
    end
  rescue
    error ->
      Bond.get_logger().warn.(["error-tracking: " <> warning, %{error: error}])
      if op == :flush, do: false
  end
end

defmodule Molecule.ErrorTracking.Console do
  @moduledoc "Scope user information to the calling process to isolate concurrent requests."
  @behaviour Molecule.ErrorTracking
  @levels %{
    "fatal" => :error,
    "error" => :error,
    "warning" => :warn,
    "info" => :info,
    "debug" => :debug
  }
  @impl true
  def set_user(_, user), do: Process.put({__MODULE__, :user}, user)
  @impl true
  def flush(_, _), do: true
  @impl true
  def capture_exception(_, error, context),
    do: report(:error, "exception", %{error: error}, context)

  @impl true
  def capture_message(_, message, level, context),
    do: report(Map.fetch!(@levels, level), "message", %{message: message, level: level}, context)

  defp report(method, kind, data, context) do
    id = Ecto.UUID.generate()

    fields =
      for key <- [:tags, :extra, :user, :request],
          value = context[key] || context[to_string(key)],
          into: data,
          do: {key, value}

    user = Process.get({__MODULE__, :user})
    fields = if user, do: Map.put_new(fields, :user, user), else: fields

    Molecule.Bond.get_logger()[method].([
      "error-tracking: #{kind} captured",
      Map.put(fields, :eventId, id)
    ])

    id
  end
end

defmodule Molecule.Activity.Console do
  @moduledoc "Report activity metadata without logging payloads or recipients."
  @behaviour Molecule.Activity
  @impl true
  def record(_, event) do
    fields =
      Map.new([:id, :type, :status, :timestamp], fn k -> {k, event[k] || event[to_string(k)]} end)

    log("[activity] #{fields.type} #{fields.status}", fields)
  end

  defp log(message, fields) do
    Molecule.Bond.get_logger().info.([message, fields])
    :ok
  rescue
    _ ->
      IO.puts(:stderr, "Activity logger failed.")
      IO.puts(message)
      :ok
  end
end

defmodule Molecule.Logger.Console do
  @moduledoc "A console sink without an additional level filter."
  def provider, do: fn level, args -> Molecule.Bond.console(level, args, 0) end
end

defmodule Molecule.Logger.Loglevel do
  @moduledoc "Share thresholds between logger instances with the same name."
  use Agent
  @levels ~w(trace debug info warn error silent)
  def start_link(_), do: Agent.start_link(fn -> %{} end, name: __MODULE__)
  def level_map, do: @levels |> Enum.with_index() |> Map.new()

  def set_level(level, name \\ "molecule") when level in @levels,
    do: Agent.update(__MODULE__, &Map.put(&1, name, level))

  def get_level(name \\ "molecule"), do: Agent.get(__MODULE__, &Map.get(&1, name, "trace"))

  def create_logger(opts \\ []) do
    name = Keyword.get(opts, :name, "molecule")
    set_level(Keyword.get(opts, :level, "trace"), name)
    provider(name)
  end

  def provider(name \\ "molecule"),
    do: fn level, args ->
      Molecule.Bond.console(level, args, Map.fetch!(level_map(), get_level(name)))
    end
end
