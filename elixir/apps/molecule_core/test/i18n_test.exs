defmodule Molecule.I18nTest do
  use ExUnit.Case
  alias Molecule.{I18n, Bond}
  alias Molecule.I18n.Simple

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/i18n.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  setup do
    old = Bond.get("i18n")
    Bond.unbond("i18n")
    on_exit(fn -> if old, do: Bond.bond("i18n", old), else: Bond.unbond("i18n") end)
    :ok
  end

  test "published core locale registry, fallback interpolation and international formats", %{
    ref: ref
  } do
    assert [
             I18n.has_provider?(),
             I18n.t("absent", %{v: 2}, %{defaultValue: "value {{v}} {{ missing }}"}),
             I18n.has_provider?()
           ] == ref["fallback"]

    for [n, locale, expected] <- ref["plurals"],
        do: assert(I18n.plural_form(n, locale) == expected)

    assert I18n.get_locale() == "en"
    assert I18n.has_provider?()
    run_cases(ref["core"], true)
    I18n.register_locale_module(%{"zhTW" => %{"key" => "繁體"}, "bad" => []})
    assert I18n.t("key", %{}, %{locale: "zh-TW"}) == "繁體"
  end

  test "published simple i18n provider, plural categories, list and relative date formats", %{
    ref: ref
  } do
    run_cases(ref["simple"], false)
  end

  defp run_cases(cases, core) do
    pid = start_supervised!({Simple, [core: core, clock: fn -> 1_700_000_000_000 end]})
    I18n.set_provider({Simple, pid})
    assert length(cases) > 200

    for c <- cases do
      op = c["op"] |> Macro.underscore() |> String.to_existing_atom()

      args =
        case {op, c["args"]} do
          {:format_relative_time, [delta, opts]} ->
            [1_700_000_000_000 + delta, opts]

          {_, args} ->
            args
        end

      if c["error"] do
        assert_raise ArgumentError, c["error"], fn -> apply(I18n, op, args) end
      else
        actual =
          case apply(I18n, op, args) do
            :ok -> nil
            value -> value
          end

        assert actual == c["value"], inspect({I18n.get_locale(), op, args, actual, c["value"]})
      end
    end
  end
end
