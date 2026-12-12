defmodule Molecule.ReportingTest do
  use ExUnit.Case
  import ExUnit.CaptureIO
  alias Molecule.{Bond, ErrorTracking, Activity}
  alias Molecule.Logger.Loglevel

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/reporting.mjs", __DIR__)])
    %{npm: Jason.decode!(raw)}
  end

  setup do
    Bond.bond("logger", fn level, args -> send(self(), {:event, [level | args]}) end)

    on_exit(fn ->
      Loglevel.set_level("trace")
      for t <- ["error-tracking", "activity-sink", "logger"], do: Bond.unbond_all(t)
    end)
  end

  defp json(v), do: v |> Jason.encode!() |> Jason.decode!()
  def capture_message(_, _, _, _), do: raise("offline")
  def capture_exception(_, _, _), do: raise("offline")
  def set_user(_, _), do: raise("offline")
  def flush(_, _), do: raise("offline")

  defp capture do
    ErrorTracking.set_user(%{id: "person"})

    [
      ErrorTracking.capture_message("start"),
      ErrorTracking.capture_exception("error"),
      ErrorTracking.flush()
    ]
  end

  test "published error tracking defaults and warning isolation", %{npm: ref} do
    refute ErrorTracking.has_provider?()
    assert is_nil(ErrorTracking.get_optional_provider())
    assert_raise ArgumentError, ref["missing"], &ErrorTracking.get_provider/0
    assert capture() == ref["absent"]
    ErrorTracking.set_provider({__MODULE__, []})
    assert ErrorTracking.has_provider?()
    assert ErrorTracking.get_provider() == {__MODULE__, []}
    assert capture() == ref["failed"]

    rows =
      for _ <- 1..4 do
        assert_received {:event, [level, msg, %{error: error}]}
        [level, msg, Exception.message(error)]
      end

    assert json(rows) == ref["warnings"]
  end

  test "published console tracking captures levels, event IDs and contextual user overrides", %{
    npm: ref
  } do
    ErrorTracking.set_provider({ErrorTracking.Console, []})
    ErrorTracking.set_user(%{id: "person"})

    rows =
      for level <- ~w(debug info warning error fatal exception) do
        id =
          if level == "exception",
            do: ErrorTracking.capture_exception("oops", %{user: %{id: "another"}}),
            else:
              ErrorTracking.capture_message("event", level, %{
                tags: %{one: "two"},
                extra: %{v: 1},
                request: %{method: "PUT"}
              })

        assert {:ok, ^id} = Ecto.UUID.cast(id)
        assert_received {:event, [method, label, %{eventId: ^id} = data]}
        [method, label, Map.delete(data, :eventId)]
      end

    ErrorTracking.set_user(nil)
    assert ErrorTracking.flush(10)
    assert json(rows) == ref["events"]
  end

  test "published activity logger excludes message content and recipient", %{npm: ref} do
    Activity.set_sink({Activity.Console, []})

    Activity.record(%{
      type: "sms",
      status: "sent",
      timestamp: "now",
      id: "1",
      recipient: "private",
      payload: %{body: "private"}
    })

    assert_received {:event, row}
    assert json([row]) == ref["activity"]
    Bond.bond("logger", fn _, _ -> raise "offline" end)

    assert capture_io(:stderr, fn ->
             assert capture_io(fn -> Activity.record(%{type: "sms", status: "sent"}) end) ==
                      "[activity] sms sent\n"
           end) == "Activity logger failed.\n"
  end

  defp output(level, args) do
    op = String.to_existing_atom(level)
    device = if op in [:trace, :warn, :error], do: :stderr, else: :stdio
    capture_io(device, fn -> Bond.get_logger()[op].(args) end)
  end

  test "published console sink forwards every level and multiple arguments", %{npm: ref} do
    Bond.bond("logger", Molecule.Logger.Console.provider())
    for [level | args] <- ref["console"], do: assert(output(level, args) == "first second\n")
  end

  test "published loglevel thresholds and named instance sharing", %{npm: ref} do
    assert Loglevel.level_map() == ref["levelMap"]
    Bond.bond("logger", Loglevel.provider())

    for [threshold, expected] <- ref["levels"] do
      Loglevel.set_level(threshold)
      assert Loglevel.get_level() == threshold

      actual =
        for level <- ~w(trace debug info warn error),
            out = output(level, [level]),
            out != "",
            do: String.trim(out)

      assert actual == expected
    end

    Bond.bond("logger", Loglevel.create_logger(name: "a"))
    Loglevel.create_logger(name: "a", level: "warn")
    assert output("info", ["suppressed"]) == ""
    assert [String.trim(output("warn", ["kept"]))] == ref["shared"]
  end
end
