defmodule Molecule.Logger do
  @moduledoc "Lazy environment threshold and replaceable logging sink."
  alias Molecule.Bond
  @levels ~w(trace debug info warn error silent)
  @key {__MODULE__, :level}

  def level do
    case :persistent_term.get(@key, nil) do
      nil ->
        initial = System.get_env("LOG_LEVEL", "info") |> String.downcase()
        value = if initial in @levels, do: initial, else: "info"
        set_level(value)
        value

      value ->
        value
    end
  end

  def set_level(value) when value in @levels, do: :persistent_term.put(@key, value)
  def set_logger(sink), do: Bond.bond("logger", sink)
  def reset_logger, do: set_logger(:console)
  def has_logger?, do: Bond.get("logger") not in [nil, :console]

  for {name, priority} <- Enum.with_index(Enum.take(@levels, 5)) do
    op = String.to_atom(name)

    def unquote(op)(args) do
      if unquote(priority) >= Enum.find_index(@levels, &(&1 == level())) do
        if has_logger?() do
          Bond.get_logger()[unquote(op)].(args)
        else
          Bond.console(unquote(op), List.wrap(args), 0)
        end
      end

      :ok
    end
  end
end
