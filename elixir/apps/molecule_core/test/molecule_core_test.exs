defmodule Molecule.BondTest do
  use ExUnit.Case
  alias Molecule.Bond

  setup do
    on_exit(fn ->
      Bond.configure(strict: false)
      Bond.unbond_all("cache")
      Bond.unbond_all("queue")
    end)
  end

  test "singleton and named operations match published api-bond" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/bond.mjs", __DIR__)])
    Bond.bond("cache", "memory")
    Bond.bond("cache", "redis")
    Bond.bond("cache", "primary", "local")
    Bond.configure(strict: true)
    duplicate = assert_raise ArgumentError, fn -> Bond.bond("cache", "primary", "other") end

    actual = [
      Bond.fetch!("cache"),
      Bond.get_all("cache"),
      duplicate.message,
      Bond.unbond("cache"),
      Bond.unbond("cache"),
      Bond.bonded?("cache", "primary")
    ]

    missing = assert_raise ArgumentError, fn -> Bond.fetch!("cache") end
    Bond.unbond_all("cache")
    assert actual ++ [missing.message, Bond.bonded?("cache", "primary")] == :json.decode(json)
  end

  test "strict mode admits exactly one concurrent registration" do
    Bond.configure(strict: true)

    results =
      Task.async_stream(1..32, fn n ->
        try do
          Bond.bond("queue", n)
        rescue
          ArgumentError -> :duplicate
        end
      end)
      |> Enum.frequencies()

    assert results == %{{:ok, :ok} => 1, {:ok, :duplicate} => 31}
    assert Bond.fetch!("queue") in 1..32
  end

  test "expected providers, configuration and late-bound facades match npm" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/registry.mjs", __DIR__)])
    expected = Jason.decode!(json)
    old = System.get_env("LOG_LEVEL")

    on_exit(fn ->
      if old, do: System.put_env("LOG_LEVEL", old), else: System.delete_env("LOG_LEVEL")
      Bond.configure(verbose: false)

      for type <- ~w(sms payments ai analytics logger) do
        Bond.unexpect(type)
        Bond.unbond_all(type)
      end
    end)

    for type <- ~w(sms payments sms ai), do: Bond.expect(type)
    Bond.bond("ai", "x", "test")
    first = assert_raise ArgumentError, &Bond.validate!/0
    Bond.unexpect("payments")
    Bond.bond("sms", "a")
    second = assert_raise ArgumentError, &Bond.validate!/0
    Bond.bond("ai", "default")
    assert Bond.validate!() == :ok
    Bond.unbond_all("ai")
    Bond.unbond_all("sms")
    last = assert_raise ArgumentError, &Bond.validate!/0
    assert [first.message, second.message, "ok", last.message] == expected["messages"]
    Bond.configure(strict: true)
    Bond.configure(verbose: true)
    assert Jason.decode!(Jason.encode!(Bond.config())) == expected["config"]
    logger = Bond.get_logger()
    analytics = Bond.get_analytics()
    assert :ok = analytics.track.(%{name: "ignored"})

    for id <- ~w(one two) do
      Bond.bond("logger", %{info: fn x, y -> send(self(), {:event, [id, x, y]}) end})

      Bond.bond(
        "analytics",
        Map.new([:track, :identify, :page], fn op ->
          {op, fn e -> send(self(), {:event, [id, to_string(op), e]}) end}
        end)
      )

      logger.info.(["hello", 1])
      analytics.identify.(%{"userId" => "alice"})
      analytics.track.(%{"name" => "signup"})
      analytics.page.(%{"path" => "/"})
      Bond.bond("logger", nil)
      Bond.bond("analytics", nil)
    end

    for call <- expected["calls"], do: assert_receive({:event, ^call})
    refute_received {:event, _}

    for min <- ~w(debug garbage SILENT warn), level <- [:trace, :debug, :info, :warn, :error] do
      System.put_env("LOG_LEVEL", min)
      message = min <> "-" <> to_string(level)
      device = if level in [:warn, :error, :trace], do: :stderr, else: :stdio
      out = ExUnit.CaptureIO.capture_io(device, fn -> logger[level].(message) end)
      assert out == if(message in expected["levels"], do: message <> "\n", else: "")
    end
  end
end
