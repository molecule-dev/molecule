defmodule Molecule.LoggerTest do
  use ExUnit.Case
  alias Molecule.Logger

  test "lazy threshold, all log levels and sink replacement match npm" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/logger.mjs", __DIR__)])
    ref = Jason.decode!(json)
    old = System.get_env("LOG_LEVEL")

    cached = :persistent_term.get({Logger, :level}, nil)
    :persistent_term.erase({Logger, :level})

    on_exit(fn ->
      Molecule.Bond.unbond("logger")
      if cached, do: Logger.set_level(cached), else: :persistent_term.erase({Logger, :level})
      if old, do: System.put_env("LOG_LEVEL", old), else: System.delete_env("LOG_LEVEL")
    end)

    System.put_env("LOG_LEVEL", "WARN")
    assert Logger.level() == ref["initial"]
    System.put_env("LOG_LEVEL", "trace")
    assert Logger.level() == ref["cached"]
    levels = [:trace, :debug, :info, :warn, :error]
    initial = Logger.has_logger?()

    flags =
      for id <- ~w(one two) do
        Logger.set_logger(
          Map.new(levels, fn op ->
            {op, fn min, info -> send(self(), {:call, [id, to_string(op), min, info]}) end}
          end)
        )

        for min <- levels ++ [:silent] do
          Logger.set_level(to_string(min))

          for op <- levels do
            apply(Logger, op, [[to_string(min), %{"test" => true}]])
          end
        end

        Logger.has_logger?()
      end

    Logger.reset_logger()
    assert [initial | flags] ++ [Logger.has_logger?()] == ref["flags"]
    for row <- ref["calls"], do: assert_receive({:call, ^row})
    refute_received {:call, _}
    Logger.set_level("debug")
    assert ExUnit.CaptureIO.capture_io(fn -> Logger.debug("console") end) == "console\n"
  end
end
