defmodule Molecule.Config do
  @moduledoc "Typed reads and schema validation through the config bond."
  alias Molecule.Bond
  @callback get(term(), String.t(), term()) :: term()
  @callback get_required(term(), String.t()) :: term()
  @callback has?(term(), String.t()) :: boolean()
  @callback validate(term(), list()) :: map()
  @optional_callbacks validate: 2

  def set_provider(provider), do: Bond.bond("config", provider)
  def has_provider?, do: Bond.bonded?("config")

  def get_provider,
    do:
      Bond.get("config") ||
        raise(ArgumentError, "No configuration provider set. Call setProvider() first.")

  def get(key, default \\ nil) do
    {mod, ref} = get_provider()
    mod.get(ref, key, default)
  end

  def get_required(key) do
    {mod, ref} = get_provider()
    mod.get_required(ref, key)
  end

  def get_string(key, default \\ nil), do: get(key, default)
  def get_number(key, default \\ nil), do: number(get(key)) || default

  def get_boolean(key, default \\ nil) do
    case get(key) do
      nil -> default
      v -> String.downcase(v) in ~w(true 1 yes)
    end
  end

  def get_json(key, default \\ nil) do
    with s when is_binary(s) <- get(key), {:ok, v} <- Jason.decode(s) do
      v
    else
      _ -> default
    end
  end

  def has?(key) do
    {mod, ref} = get_provider()
    mod.has?(ref, key)
  end

  def validate(schema) do
    {mod, ref} = get_provider()

    unless Code.ensure_loaded?(mod) and function_exported?(mod, :validate, 2),
      do: raise(ArgumentError, "Current configuration provider does not support validation.")

    mod.validate(ref, schema)
  end

  @doc false
  def number(nil), do: nil

  def number(s) do
    value = String.trim(s)

    case value do
      "" ->
        0

      <<?0, kind, rest::binary>> when kind in ~c"xXbBoO" ->
        base =
          cond do
            kind in ~c"xX" -> 16
            kind in ~c"bB" -> 2
            true -> 8
          end

        case Integer.parse(rest, base) do
          {n, ""} -> if !String.starts_with?(rest, ["+", "-"]), do: n
          _ -> nil
        end

      v when v in ["Infinity", "+Infinity"] ->
        :infinity

      "-Infinity" ->
        :negative_infinity

      _ ->
        if Regex.match?(~r/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/, value) do
          clean =
            value
            |> String.replace(~r/^([+-]?)\./, "\\g{1}0.")
            |> String.replace(~r/\.(?=[eE]|$)/, ".0")

          case Float.parse(clean) do
            {v, ""} -> if v == trunc(v), do: trunc(v), else: v
            _ -> if String.starts_with?(clean, "-"), do: :negative_infinity, else: :infinity
          end
        end
    end
  end
end

defmodule Molecule.Config.Env do
  @moduledoc "Live environment or isolated mutable configuration, selectable at registration."
  use Agent
  @behaviour Molecule.Config
  def start_link(opts),
    do: Agent.start_link(fn -> Keyword.get(opts, :env, %{}) end, Keyword.take(opts, [:name]))

  def get_all(:system), do: System.get_env()
  def get_all(ref), do: Agent.get(ref, & &1)
  @impl true
  def get(:system, key, default), do: System.get_env(key) || default
  def get(ref, key, default), do: Map.get(get_all(ref), key, default)
  @impl true
  def has?(ref, key), do: get(ref, key, nil) != nil
  defp required(key), do: "Required configuration '#{key}' is not set."
  @impl true
  def get_required(ref, key), do: get(ref, key, nil) || raise(ArgumentError, required(key))
  defp string(nil), do: "null"

  defp string(v) when is_list(v),
    do: Enum.map_join(v, ",", fn x -> if is_nil(x), do: "", else: string(x) end)

  defp string(v) when is_map(v), do: "[object Object]"
  defp string(v) when is_float(v) and trunc(v) == v, do: to_string(trunc(v))
  defp string(v), do: to_string(v)
  def set(:system, key, v), do: System.put_env(key, string(v))
  def set(ref, key, v), do: Agent.update(ref, &Map.put(&1, key, string(v)))
  @impl true
  def validate(ref, schema) do
    env = get_all(ref)

    errors =
      for spec <- schema,
          key = spec["key"],
          msg <- errors(spec, key, env[key]),
          do: %{key: key, message: msg}

    %{valid: errors == [], errors: errors, warnings: []}
  end

  defp errors(spec, key, nil), do: if(spec["required"], do: [required(key)], else: [])

  defp errors(spec, key, v) do
    prefix = "Configuration '#{key}' "

    type =
      case spec["type"] do
        "number" ->
          case Molecule.Config.number(v) do
            nil ->
              ["must be a number."]

            n ->
              low = spec["min"]
              high = spec["max"]

              [
                if(low && (n == :negative_infinity || n < low), do: "must be at least #{low}."),
                if(high && n != :negative_infinity && n > high, do: "must be at most #{high}.")
              ]
          end

        "boolean" ->
          [
            unless(String.downcase(v) in ~w(true false 1 0),
              do: "must be a boolean (true/false/1/0)."
            )
          ]

        "json" ->
          [unless(match?({:ok, _}, Jason.decode(v)), do: "must be valid JSON.")]

        _ ->
          []
      end

    pattern = spec["pattern"]
    enum = spec["enum"]

    rest = [
      if(pattern && pattern != "" && !Regex.match?(Regex.compile!(pattern), v),
        do: "does not match pattern '#{pattern}'."
      ),
      if(enum && v not in enum, do: "must be one of: #{Enum.join(enum, ", ")}.")
    ]

    for msg <- type ++ rest, msg, do: prefix <> msg
  end
end
