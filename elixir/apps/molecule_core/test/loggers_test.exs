defmodule Molecule.StructuredLogTest do
  use ExUnit.Case
  alias Molecule.Logger.{Pino, Winston}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/loggers.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  for kind <- ["pino", "winston"] do
    test "published #{kind} structured metadata, formatting, severity thresholds and silent logging",
         %{ref: r} do
      kind = unquote(kind)
      rows = Enum.filter(r["rows"], &(&1["kind"] == kind))
      assert length(rows) == 6
      assert length(r["args"]) == 9
      assert length(r["levels"]) == 5

      for row <- rows do
        sink = fn line -> send(self(), {:event, Jason.decode!(line)}) end

        logger =
          if kind == "pino",
            do: Pino.create_logger(destination: sink, level: row["level"], name: "test"),
            else:
              Winston.create_logger(
                level: row["level"],
                transports: [%{type: "stream", options: %{stream: sink}}]
              )

        for level <- r["levels"],
            args <- r["args"],
            do: logger.(String.to_existing_atom(level), args)

        for expected <- row["events"] do
          assert_received {:event, actual}
          assert Map.drop(actual, ~w(time hostname pid timestamp)) == expected
        end

        refute_received {:event, _}
      end
    end
  end

  @tag :tmp_dir
  test "file delivery, per-transport suppression, child bindings and registered variadic logger",
       %{tmp_dir: tmp} do
    file = Path.join(tmp, "out.log")
    sink = Pino.create_child_logger(%{request: 42}, destination: {:file, file})
    old = Molecule.Bond.get("logger")

    on_exit(fn ->
      if old, do: Molecule.Bond.bond("logger", old), else: Molecule.Bond.unbond("logger")
    end)

    Molecule.Logger.set_logger(sink)
    Molecule.Bond.get_logger().info.(["done", %{count: 2}])
    assert %{"request" => 42, "count" => 2, "msg" => "done"} = Jason.decode!(File.read!(file))

    w =
      Winston.create_logger(
        transports: [%{type: "file", level: "error", options: %{filename: file}}]
      )

    w.(:info, ["suppressed"])
    w.(:error, ["failed"])
    assert [_, line] = File.read!(file) |> String.split("\n", trim: true)
    assert Jason.decode!(line)["message"] == "failed"
    assert_raise ArgumentError, fn -> Winston.create_logger(transports: [%{type: "stream"}]) end
  end
end
