defmodule Molecule.Provider do
  @moduledoc """
  Compile pure core delegators into OTP behaviours and public functions.
  Providers implement each operation with their registration options as the
  first argument. Dispatch reads the registry at call time, including after
  replacement. Trailing defaults follow the TypeScript signature.
  """
  @external_resource Path.expand("../priv/provider-contracts.json", __DIR__)
  @contracts @external_resource |> File.read!() |> Jason.decode!()
  def contracts, do: @contracts
  def module("ai"), do: Molecule.AI
  def module(type), do: Module.concat(Molecule, Macro.camelize(String.replace(type, "-", "_")))
  def function(name), do: Macro.underscore(name) |> String.to_atom()

  defmacro __using__(type) do
    %{"error" => error, "methods" => methods} = contract = Map.fetch!(@contracts, type)

    functions =
      for m <- methods do
        name = function(m["name"])
        op = function(m["operation"])
        vars = Enum.map(m["params"], &Macro.var(function("arg_" <> &1), nil))
        types = Enum.map(vars, fn _ -> quote(do: term()) end)

        args =
          for {var, i} <- Enum.with_index(vars) do
            default = if Enum.at(m["emptyDefaults"] || [], i), do: quote(do: %{}), else: nil
            if i < m["required"], do: var, else: {:\\, [], [var, default]}
          end

        quote do
          @callback unquote(op)(term(), unquote_splicing(types)) :: term()
          if unquote(!!m["unsupported"]),
            do: @optional_callbacks([{unquote(op), unquote(length(vars) + 1)}])

          def unquote(name)(unquote_splicing(args)) do
            {module, opts} = provider!()

            if unquote(!!m["unsupported"]) and
                 not (Code.ensure_loaded?(module) and
                        function_exported?(module, unquote(op), unquote(length(vars) + 1))) do
              raise ArgumentError, unquote(m["unsupported"] || "")
            end

            result = apply(module, unquote(op), [opts, unquote_splicing(vars)])
            if unquote(!!m["discard"]), do: nil, else: result
          end
        end
      end

    quote do
      @moduledoc unquote("Native provider interface for @molecule/api-" <> type <> ".")
      alias Molecule.Bond
      @type_name unquote(type)
      if unquote(!!contract["optional"]) do
        def get_optional_provider, do: Bond.get(@type_name)
      else
        unless unquote(!!contract["notRequired"]), do: def(expect, do: Bond.expect(@type_name))
      end

      def set_provider(module, opts \\ []) when is_atom(module),
        do: Bond.bond(@type_name, {module, opts})

      def has_provider?, do: Bond.bonded?(@type_name)
      def provider!, do: Bond.get(@type_name) || raise(ArgumentError, unquote(error))
      unquote_splicing(functions)
    end
  end
end
