defmodule Molecule.Secrets do
  @moduledoc "Ordered secret declarations, provider dispatch and value-free configuration reports."
  use Agent
  alias Molecule.Bond

  @external_resource Path.expand("../priv/secret-definitions.json", __DIR__)
  @catalog @external_resource |> File.read!() |> Jason.decode!()
  @callback get(keyword(), String.t()) :: String.t() | nil
  @callback get_many(keyword(), [String.t()]) :: map()
  @callback sync_to_env(keyword(), [String.t()]) :: :ok
  @optional_callbacks get_many: 2, sync_to_env: 2
  def start_link(opts) do
    Agent.start_link(
      fn ->
        definitions =
          Keyword.get(opts, :packages, [])
          |> Enum.flat_map(&declarations/1)
          |> Enum.reduce(@catalog["common"], fn d, acc -> put(acc, "key", d) end)

        %{definitions: definitions, provisioners: []}
      end,
      name: __MODULE__
    )
  end

  def declarations(package), do: @catalog["providers"][package] || []
  def register_package(package), do: register_many(declarations(package))

  defp put(list, key, value) do
    case Enum.find_index(list, &(&1[key] == value[key])) do
      nil -> list ++ [value]
      index -> List.replace_at(list, index, value)
    end
  end

  def register(definition), do: register_many([definition])

  def register_many(definitions) do
    Agent.update(__MODULE__, fn s ->
      %{
        s
        | definitions:
            Enum.reduce(definitions, s.definitions, fn d, acc -> put(acc, "key", d) end)
      }
    end)
  end

  def definitions, do: Agent.get(__MODULE__, & &1.definitions)

  def definitions(keys) do
    all = Map.new(definitions(), &{&1["key"], &1})
    for key <- keys, Map.has_key?(all, key), do: all[key]
  end

  def definition(key), do: List.first(definitions([key]))

  def register_provisioner(p),
    do:
      Agent.update(__MODULE__, fn s -> %{s | provisioners: put(s.provisioners, "service", p)} end)

  def provisioners, do: Agent.get(__MODULE__, & &1.provisioners)
  def provisioner(service), do: Enum.find(provisioners(), &(&1["service"] == service))

  def provisioner_for(key),
    do: Enum.find(provisioners(), fn p -> Enum.any?(p["secrets"], &(&1["key"] == key)) end)

  def set_provider(module, opts \\ []), do: Bond.bond("secrets", {module, opts})
  def provider, do: Bond.get("secrets")
  def has_provider?, do: Bond.bonded?("secrets")

  def get(key) when is_binary(key) do
    case provider() do
      nil -> System.get_env(key)
      {module, opts} -> module.get(opts, key)
    end
  end

  defp callback?(module, fun),
    do: Code.ensure_loaded?(module) and function_exported?(module, fun, 2)

  def get_many(keys) do
    with {module, opts} <- provider(), true <- callback?(module, :get_many) do
      module.get_many(opts, keys)
    else
      _ -> Map.new(keys, &{&1, get(&1)})
    end
  end

  def required!(key) do
    case get(key) do
      v when v in [nil, ""] ->
        raise ArgumentError,
              "Required secret '#{key}' is not set. Check your environment configuration."

      v ->
        v
    end
  end

  def validate(definitions) do
    for d <- definitions do
      key = d["key"]
      value = get(key)
      present = value not in [nil, ""]
      result = %{"key" => key, "valid" => true}
      result = if present, do: Map.put(result, "value", "***"), else: result

      cond do
        not present and d["required"] != false ->
          Map.merge(result, %{"valid" => false, "error" => "Required secret '#{key}' is not set"})

        present and is_binary(d["pattern"]) and
            not Regex.match?(Regex.compile!(d["pattern"]), value) ->
          Map.merge(result, %{
            "valid" => false,
            "error" => "Secret '#{key}' does not match expected pattern"
          })

        true ->
          result
      end
    end
  end

  def configured?(definitions), do: Enum.all?(validate(definitions), & &1["valid"])

  def sync_to_env(keys) do
    case provider() do
      nil ->
        :ok

      {module, opts} ->
        if callback?(module, :sync_to_env) do
          module.sync_to_env(opts, keys)
        else
          get_many(keys)
          |> Map.take(keys)
          |> Enum.reject(fn {_, v} -> is_nil(v) end)
          |> System.put_env()
        end
    end
  end

  def resolve_all(keys \\ nil)
  def resolve_all(nil), do: resolve_all(Enum.map(definitions(), & &1["key"]))
  def resolve_all([]), do: :ok
  def resolve_all(keys), do: sync_to_env(keys)

  defp resolve(key) do
    get(key) || System.get_env(key)
  rescue
    _ -> System.get_env(key)
  end

  def report(keys \\ nil) do
    defs = if keys, do: definitions(keys), else: definitions()

    entries =
      for d <- defs do
        status =
          cond do
            resolve(d["key"]) not in [nil, ""] -> "set"
            Map.has_key?(d, "default") -> "default"
            true -> "missing"
          end

        Map.take(d, ~w(key description helpUrl))
        |> Map.merge(%{"status" => status, "required" => d["required"] != false})
      end

    {required, optional} =
      Enum.filter(entries, &(&1["status"] == "missing")) |> Enum.split_with(& &1["required"])

    %{
      "ok" => required == [],
      "entries" => entries,
      "missingRequired" => required,
      "missingOptional" => optional
    }
  end

  def log_report(report) do
    logger = Bond.get_logger()
    required = report["missingRequired"]
    optional = report["missingOptional"]

    for entry <- required do
      suffix = if entry["helpUrl"], do: " (get it at #{entry["helpUrl"]})", else: ""

      logger.warn.(
        "config: #{entry["key"]} is not set — #{entry["description"] || "required by an installed integration"}" <>
          suffix
      )
    end

    if optional != [],
      do:
        logger.info.(
          "config: optional secrets not set: " <> Enum.map_join(optional, ", ", & &1["key"])
        )

    n = length(report["entries"])

    suffix =
      if report["ok"],
        do: "",
        else: " — #{length(required)} required missing (see warnings above)"

    logger.info.("config: #{n - length(required)}/#{n} registered secrets configured" <> suffix)
    report
  end

  def not_configured(key, capability \\ nil) do
    not_configured(key, capability, definition(key))
  end

  def not_configured(key, capability, d) do
    suffix = if capability in [nil, ""], do: "", else: " — #{capability} is disabled"

    parts = [
      "#{key} is not set#{suffix}.",
      d["description"],
      if(d["helpUrl"], do: "Get it at #{d["helpUrl"]} and add it to api/.env.")
    ]

    %{
      "message" => Enum.reject(parts, &(&1 in [nil, ""])) |> Enum.join(" "),
      "statusCode" => 503,
      "errorKey" => "config.notConfigured"
    }
  end
end
