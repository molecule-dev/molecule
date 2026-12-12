defmodule Molecule.RegistriesTest do
  use ExUnit.Case
  alias Molecule.{Provider, ProviderRegistry, Bond}

  setup_all do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/registries.mjs", __DIR__)])
    %{published: Jason.decode!(json)}
  end

  defp snapshot(api, named) do
    value = api.get_provider()
    row = %{"one" => value, "present" => api.has_provider?()}

    row =
      if function_exported?(api, :provider!, 0) do
        result =
          if value,
            do: api.provider!(),
            else: assert_raise(ArgumentError, &api.provider!/0).message

        Map.put(row, "required", result)
      else
        row
      end

    if named,
      do:
        Map.merge(row, %{
          "all" => api.all(),
          "first" => api.by_name("first"),
          "found" => api.has_provider?("second")
        }),
      else: row
  end

  for {dir, profile} <- ProviderRegistry.profiles() do
    @dir dir
    @profile profile
    test "published #{@dir} provider resolution and public exports", %{published: published} do
      api = Provider.module(@dir)
      type = @profile["type"]
      named = @profile["named"]
      ref = published[@dir]

      on_exit(fn ->
        Bond.unexpect(type)

        for key <- [type, "content-classifier", "project-archive-external-state"],
            do: Bond.unbond_all(key)
      end)

      assert api.category() == type
      assert length(api.behaviour_info(:callbacks)) == length(@profile["methods"])
      first = snapshot(api, named)

      if @profile["required"] do
        api.expect()
        assert_raise ArgumentError, ~r/Missing required bond providers/, &Bond.validate!/0
      end

      rows =
        if named do
          for f <- [
                fn -> api.set_provider("first", %{"id" => 1}) end,
                fn -> api.set_provider("second", %{"id" => 2}) end,
                fn -> api.set_provider(%{"id" => 3}) end,
                fn -> Bond.unbond(type) end,
                fn -> Bond.unbond(type, "first") end
              ] do
            f.()
            snapshot(api, named)
          end
        else
          []
        end

      final =
        for id <- [4, 5] do
          api.set_provider(%{"id" => id})
          assert Bond.validate!() == :ok
          assert Bond.get(type) == %{"id" => id}
          snapshot(api, named)
        end

      assert [first] ++ rows ++ final == ref["cases"]
      extra(@dir, api, ref["extra"])
    end
  end

  def estimate_image_input_tokens(result, %{width: 400, height: 300}), do: result
  defp json(value), do: value |> Jason.encode!() |> Jason.decode!()

  defp extra("model-hosting", api, ref) do
    for [spec, caps, valid, message] <- ref["rows"] do
      assert Regex.match?(api.endpoint_name_re(), spec["name"]) == valid

      if message,
        do:
          assert_raise(ArgumentError, message, fn ->
            api.assert_deployable!(spec, caps, "local")
          end),
        else: assert(:ok == api.assert_deployable!(spec, caps, "local"))
    end
  end

  defp extra("channel", api, ref) do
    assert_raise ArgumentError, ref["missing"], fn -> api.provider!("missing") end
    assert api.provider!("second") == ref["found"]
  end

  defp extra("ai", api, ref) do
    image = %{width: 400, height: 300}

    assert Enum.map(
             [nil, {Molecule.AI.Anthropic, []}],
             &json(api.estimate_image_input_tokens(&1, image))
           ) == ref["absent"]

    for [value, expected] <- ref["estimates"],
        do: assert(json(api.estimate_image_input_tokens({__MODULE__, value}, image)) == expected)
  end

  defp extra("moderation", api, ref) do
    assert_raise ArgumentError, ref["error"], &api.classifier!/0
    api.set_classifier(%{"id" => 1})
    assert [api.has_classifier?(), api.classifier(), api.classifier!()] == ref["values"]
  end

  defp extra("project-archive", api, ref) do
    api.set_external(%{"kind" => "db", "id" => 7})

    assert [api.format_version(), api.has_external?(), api.external("db"), api.external()] ==
             ref["values"]
  end

  defp extra("paracrine", api, ref) do
    assert [api.category(), api.broadcast()] == ref["values"]
    for [id, valid] <- ref["ids"], do: assert(api.agent_id?(id) == valid)
  end

  defp extra("staging", api, ref) do
    for [branch, n, expected] <- ref["slugs"],
        do: assert(api.branch_to_slug(branch, n) == expected)
  end

  defp extra(_, _, empty), do: assert(empty == %{})
end
