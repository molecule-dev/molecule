defmodule MoleculeWeb.LifecycleTest do
  use ExUnit.Case
  alias Molecule.{Bond, Lifecycle}
  alias Molecule.Lifecycle.OTP

  defp probe(path) do
    conn = Plug.Test.conn(:get, "/health/" <> path) |> MoleculeWeb.Endpoint.call([])
    headers = conn.resp_headers |> Map.new() |> Map.take(~w(cache-control connection))
    %{code: conn.status, headers: headers, body: Jason.decode!(conn.resp_body)}
  end

  defp normalize(data) when is_list(data), do: Enum.map(data, &normalize/1)

  defp normalize(data) when is_map(data) do
    Map.new(data, fn
      {k, v} when k in ["durationMs", "uptimeMs"] ->
        assert is_integer(v) and v >= 0
        {k, 0}

      {k, v} ->
        {k, normalize(v)}
    end)
  end

  defp normalize(v), do: v

  test "queued registrations, probes, timeouts, drain ordering and shutdown match npm" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/lifecycle.mjs", __DIR__)])
    ref = Jason.decode!(json)
    previous = Lifecycle.provider!()
    registrations = Agent.get(Lifecycle, & &1)

    on_exit(fn ->
      Agent.update(Lifecycle, fn _ -> registrations end)
      Bond.bond("process-lifecycle", previous)
    end)

    Lifecycle.reset_registrations()
    Bond.unbond("process-lifecycle")
    refute Lifecycle.has_provider?()
    assert_raise ArgumentError, ref["missing"], &Lifecycle.provider!/0
    cancel = Lifecycle.register(:readiness, %{name: "cancel", check: fn -> false end})
    cancel.()

    Lifecycle.register(:readiness, %{
      name: "cache",
      critical: false,
      check: fn -> %{ok: false, detail: "offline"} end
    })

    Lifecycle.register(:liveness, %{name: "application", check: fn -> true end})
    Lifecycle.register(:warmup, %{name: "init", run: fn -> :ok end})
    parent = self()

    for {name, order} <- [{"last", 99}, {"first", 1}, {"second", 1}] do
      Lifecycle.register(:shutdown, %{
        name: name,
        order: order,
        run: fn -> send(parent, {:event, name}) end
      })
    end

    Lifecycle.register(:drain, %{
      name: "drain",
      run: fn reason -> send(parent, {:event, reason}) end
    })

    for id <- 1..2 do
      server = start_supervised!({OTP, []}, id: id)
      Lifecycle.set_provider(OTP, server)
    end

    assert Lifecycle.has_provider?()
    cold = Lifecycle.ready()
    warmup = Lifecycle.run_warmup()
    assert Lifecycle.warm?()
    Lifecycle.mark_ready()
    release = Lifecycle.begin_request()
    refute Lifecycle.wait_for_requests_to_drain(0)
    first = probe("ready")
    ready = probe("ready")
    release.()
    release.()
    assert Lifecycle.wait_for_requests_to_drain(0)
    live = probe("live")
    cancel = Lifecycle.register(:readiness, %{name: "db", check: fn -> false end})
    failed = Lifecycle.ready()
    cancel.()

    timeout =
      Lifecycle.register(:liveness, %{
        name: "slow",
        timeout_ms: 10,
        check: fn -> Process.sleep(500) end
      })

    stalled = Lifecycle.live()
    timeout.()
    Lifecycle.start_draining("rolling")
    assert Lifecycle.draining?()
    drain = Lifecycle.run_drain_hooks("rolling")
    assert Lifecycle.run_drain_hooks("ignored") == drain
    draining = probe("ready")
    shutdown = Lifecycle.run_shutdown_hooks()
    assert Lifecycle.run_shutdown_hooks() == shutdown
    stopped = probe("live")

    events =
      for _ <- 1..4 do
        assert_receive {:event, event}
        event
      end

    refute_received {:event, _}

    reports = %{
      cold: cold,
      warmup: warmup,
      first: first,
      ready: ready,
      live: live,
      failed: failed,
      stalled: stalled,
      drain: drain,
      draining: draining,
      shutdown: shutdown,
      stopped: stopped,
      events: events
    }

    assert reports |> Jason.encode!() |> Jason.decode!() |> normalize() == ref["reports"]
  end
end
