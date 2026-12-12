defmodule Molecule.ProviderRegistry do
  @moduledoc "Compile named and singleton provider contracts into OTP behaviours."
  @external_resource Path.expand("../priv/registries.json", __DIR__)
  @profiles @external_resource |> File.read!() |> Jason.decode!()
  def profiles, do: @profiles

  defmacro __using__(dir) do
    profile = Map.fetch!(@profiles, dir)

    callbacks =
      for method <- profile["methods"] do
        op = Molecule.Provider.function(method["name"])
        args = List.duplicate(quote(do: term()), method["arity"] + 1)

        quote do
          @callback unquote(op)(unquote_splicing(args)) :: term()
          if unquote(method["optional"]),
            do: @optional_callbacks([{unquote(op), unquote(length(args))}])
        end
      end

    quote do
      alias Molecule.Bond
      @category unquote(profile["type"])
      @moduledoc unquote("Native registry for " <> profile["name"] <> ".")
      unquote_splicing(callbacks)
      def category, do: @category
      def set_provider(provider), do: Bond.bond(@category, provider)
      if unquote(profile["required"]), do: def(expect, do: Bond.expect(@category))

      if unquote(profile["named"]) do
        def set_provider(name, provider), do: Bond.bond_named(@category, name, provider)
        def by_name(name), do: Bond.get(@category, name)
        def all, do: Bond.get_all(@category)
        def has_provider?(name) when name in [nil, ""], do: has_provider?()
        def has_provider?(name), do: Bond.bonded?(@category, name)

        defp ambiguous? do
          @category in ["ai", "ai-agents"] and
            (Bond.promoted?(@category) or not Bond.bonded?(@category)) and
            map_size(all()) > 1
        end

        def get_provider do
          cond do
            ambiguous?() ->
              nil

            Bond.bonded?(@category) or @category == "channel" ->
              Bond.get(@category)

            true ->
              case Map.values(all()) do
                [provider] -> provider
                _ -> nil
              end
          end
        end

        def has_provider?, do: not is_nil(get_provider())
      else
        defp ambiguous?, do: false
        def get_provider, do: Bond.get(@category)
        def has_provider?, do: Bond.bonded?(@category)
      end

      if unquote(dir != "staging") do
        def provider! do
          if ambiguous?(),
            do:
              raise(
                ArgumentError,
                "Multiple named #{unquote(if dir == "ai", do: "AI", else: "AI agents")} providers are bonded and no default was set. Use getProviderByName(name) to select one."
              )

          get_provider() ||
            raise ArgumentError,
                  unquote(
                    profile["missing"] ||
                      "No paracrine store is bonded. Bond one with setProvider(provider) — @molecule/api-paracrine-file is the zero-config local one."
                  )
        end
      end
    end
  end
end
