defmodule Molecule.RecurringScheduleTest do
  use ExUnit.Case
  alias Molecule.RecurringSchedule, as: Schedule

  defp compare(row, key, error, fun) do
    if reason = row[error] do
      assert_raise ArgumentError, reason, fun
    else
      assert Map.has_key?(row, key)
      assert fun.() == row[key]
    end
  end

  test "published recurrence validation, UTC offsets, ISO weeks, leap days, negative month dates and bounds" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/recurring.mjs", __DIR__)])
    rows = Jason.decode!(raw)
    assert length(rows) == 134

    for row <- rows do
      rule = row["rule"]
      compare(row, "valid", "error", fn -> Schedule.validate_rule(rule) == :ok end)

      compare(row, "next", "nextError", fn ->
        Schedule.next_occurrence(rule, row["after"], row["options"])
      end)

      compare(row, "list", "listError", fn ->
        Schedule.expand_occurrences(rule, row["range"], row["options"])
      end)
    end
  end
end
