defmodule Molecule.FlagsNotificationsTest do
  use ExUnit.Case
  alias Molecule.{FeatureFlags, NotificationCenter, Database, Bond}

  setup_all do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/flags-notifications.mjs", __DIR__)])

    %{reference: Jason.decode!(raw)}
  end

  setup do
    original = for k <- ~w(feature-flags notification-center), do: {k, Bond.get(k)}

    on_exit(fn ->
      for {k, p} <- original, do: if(p, do: Bond.bond(k, p), else: Bond.unbond(k))
    end)

    FeatureFlags.set_provider(FeatureFlags.Database)
    NotificationCenter.set_provider(NotificationCenter.Database)
  end

  defp op(s), do: s |> Macro.underscore() |> String.to_existing_atom()
  defp normalize(v) when is_list(v), do: Enum.map(v, &normalize/1)

  defp normalize(v) when is_map(v) do
    Map.new(v, fn
      {k, s} when k in ["createdAt", "updatedAt"] ->
        assert {:ok, _, 0} = DateTime.from_iso8601(s)
        {k, :timestamp}

      {"id", id} ->
        assert {:ok, ^id} = Ecto.UUID.cast(id)
        {"id", :uuid}

      {k, val} ->
        {k, normalize(val)}
    end)
  end

  defp normalize(v), do: v

  test "published feature flag rules, rollout buckets, updates and deletion", %{reference: ref} do
    assert length(ref["flags"]) > 120
    assert Enum.all?(~w(alpha zeta absent), &is_nil(FeatureFlags.get_flag(&1)))

    on_exit(fn ->
      Database.delete_many("feature_flags", [
        %{"field" => "name", "operator" => "in", "value" => ["alpha", "zeta"]}
      ])
    end)

    for row <- ref["flags"] do
      run = fn -> apply(FeatureFlags, op(row["method"]), row["args"]) end

      cond do
        row["error"] -> assert_raise ArgumentError, row["error"], run
        Map.has_key?(row, "result") -> assert normalize(run.()) == normalize(row["result"])
        true -> assert :ok = run.()
      end
    end
  end

  test "published inbox isolation, bulk delivery, unread counts and preference patches", %{
    reference: ref
  } do
    assert length(ref["messages"]) >= 20
    ids = %{"a" => Ecto.UUID.generate(), "b" => Ecto.UUID.generate()}

    on_exit(fn ->
      for table <- ~w(notifications notification_preferences),
          do:
            Database.delete_many(table, [
              %{"field" => "user_id", "operator" => "in", "value" => Map.values(ids)}
            ])
    end)

    replacements =
      Enum.reduce(ref["messages"], ids, fn row, bindings ->
        args = substitute(row["args"], bindings)
        fun = if row["method"] == "delete", do: :delete_notification, else: op(row["method"])
        result = apply(NotificationCenter, fun, args)

        if Map.has_key?(row, "result") do
          expected = substitute(row["result"], bindings)
          assert normalize(result) == normalize(expected)

          if row["method"] == "getAll" do
            for {actual, wanted} <- Enum.zip(result["items"], expected["items"]) do
              assert actual["id"] == wanted["id"]
            end
          end
        else
          assert result == :ok
        end

        if row["method"] in ["send", "sendBulk"] do
          Enum.zip(List.wrap(row["result"]), List.wrap(result))
          |> Enum.reduce(bindings, fn {old, new}, acc -> Map.put(acc, old["id"], new["id"]) end)
        else
          bindings
        end
      end)

    assert map_size(replacements) == 5
    assert length(Enum.uniq(Map.values(replacements))) == 5
    before = NotificationCenter.get_unread_count(ids["a"])
    [first | _] = ref["messages"]
    valid = %{"userId" => ids["a"], "notification" => List.last(first["args"])}
    invalid = put_in(valid, ["notification", "title"], nil)
    assert {:failed, _} = try_bulk([valid, invalid])
    assert NotificationCenter.get_unread_count(ids["a"]) == before
  end

  defp try_bulk(list) do
    NotificationCenter.send_bulk(list)
  rescue
    e -> {:failed, e}
  end

  defp substitute(v, m) when is_list(v), do: Enum.map(v, &substitute(&1, m))
  defp substitute(v, m) when is_map(v), do: Map.new(v, fn {k, val} -> {k, substitute(val, m)} end)
  defp substitute(v, m), do: Map.get(m, v, v)
end
