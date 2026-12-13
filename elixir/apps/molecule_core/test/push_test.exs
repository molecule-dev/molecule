defmodule Molecule.PushTest do
  use ExUnit.Case
  alias Molecule.{Activity, Bond, Push}
  @payload %{title: "Hello"}
  @options %{"TTL" => 20}
  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/push.mjs", __DIR__)])
    %{npm: Jason.decode!(raw)}
  end

  setup do
    old = System.get_env("VAPID_PUBLIC_KEY")
    System.put_env("VAPID_PUBLIC_KEY", "local")

    on_exit(fn ->
      if old,
        do: System.put_env("VAPID_PUBLIC_KEY", old),
        else: System.delete_env("VAPID_PUBLIC_KEY")

      for k <- ~w(push-notifications activity-sink), do: Bond.unbond_all(k)
    end)
  end

  defmodule Sync do
    def get_public_key(_), do: "sync"
  end

  def record(pid, event), do: Kernel.send(pid, {:event, Map.drop(event, [:timestamp, :id])})
  def configure(_, c), do: Process.put(:config, c)
  def generate_vapid_keys(_), do: %{publicKey: "pub", privateKey: "fixture"}
  def get_public_key(_), do: "sync"
  def fetch_public_key(_), do: "async"
  def send(_, %{"endpoint" => "bad"}, _, _), do: raise("offline")
  def send(_, s, p, o), do: Map.reject(%{s: s, p: p, o: o}, fn {_, v} -> is_nil(v) end)

  defp normalize(rows),
    do:
      Enum.map(rows, fn
        %{error: e} = row -> %{row | error: Exception.message(e)}
        row -> row
      end)

  defp json(v), do: Jason.decode!(Jason.encode!(v))

  test "published native and web routing with isolated per-device failures", %{npm: n} do
    assert [
             Push.has_provider?(),
             Push.has_native_provider?("fcm"),
             Exception.message(assert_raise(RuntimeError, &Push.provider!/0)),
             Exception.message(assert_raise(RuntimeError, fn -> Push.native_provider!("apn") end))
           ] == n["missing"]

    for name <- ~w(apn fcm), do: Push.set_native_provider(name, {__MODULE__, []})
    assert [Push.has_provider?(), Push.has_native_provider?("fcm")] == n["native"]
    Push.set_provider({__MODULE__, []})
    assert json(normalize(Push.send_to_devices(n["targets"], @payload, @options))) == n["devices"]
    Push.set_provider({Sync, []})
    assert Push.fetch_public_key() == n["fallback"]
  end

  test "published push interception, forwarding and VAPID delegation", %{npm: n} do
    Activity.set_sink({__MODULE__, self()})
    s = hd(n["targets"])["pushSubscription"]

    for {opts, ref} <- Enum.zip([[], [real: {__MODULE__, []}]], n["capture"]) do
      Push.set_provider({Push.Capture, opts})
      Push.configure(%{subject: "test"})

      keys =
        if opts[:real],
          do: Push.generate_vapid_keys(),
          else: Exception.message(assert_raise(RuntimeError, &Push.generate_vapid_keys/0))

      rows = normalize(Push.send_many([s, %{s | "endpoint" => "bad"}], @payload, @options))
      result = Push.send(s, @payload)

      events =
        for _ <- 1..3 do
          assert_received {:event, event}
          event
        end

      refute_received {:event, _}

      assert json([
               Process.get(:config),
               Push.get_public_key(),
               Push.fetch_public_key(),
               keys,
               rows,
               result,
               events
             ]) == ref
    end
  end
end
