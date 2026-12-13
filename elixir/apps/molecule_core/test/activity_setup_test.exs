defmodule Molecule.ActivitySetupTest do
  use ExUnit.Case
  alias Molecule.{Activity, Bond, Sms}
  @categories ~w(email sms push-notifications webhook channel)
  def record(pid, row), do: Kernel.send(pid, {:status, row.status})
  def send(_, _, _, _), do: %{id: "forwarded", status: "sent"}

  test "published activity setup wraps only existing providers and distinguishes capture, tee and disabled modes" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/activity-setup.mjs", __DIR__)])
    rows = Jason.decode!(raw)
    assert length(rows) == 3
    keys = ["activity-sink" | @categories]
    old = Map.new(keys, &{&1, Bond.get(&1)})
    env = Map.new(~w(MOLECULE_ACTIVITY_MODE MOLECULE_ACTIVITY_URL), &{&1, System.get_env(&1)})

    on_exit(fn ->
      for {k, v} <- old, do: if(v, do: Bond.bond(k, v), else: Bond.unbond(k))
      for {k, v} <- env, do: if(v, do: System.put_env(k, v), else: System.delete_env(k))
    end)

    for row <- rows do
      for k <- keys, do: Bond.unbond(k)
      real = {__MODULE__, []}
      for k <- @categories, k != "channel" or row["mode"] == "tee", do: Bond.bond(k, real)
      System.put_env("MOLECULE_ACTIVITY_MODE", row["mode"])

      System.put_env(
        "MOLECULE_ACTIVITY_URL",
        if(row["mode"] == "off", do: "", else: "https://example.test/fixture")
      )

      assert :ok = Activity.Capture.setup_activity_capture()
      assert Activity.has_sink?() == row["sink"]
      if row["sink"], do: assert({Activity.HTTP, []} = Activity.get_sink())

      states =
        for k <- @categories do
          case Bond.get(k) do
            nil -> "missing"
            ^real -> "real"
            _ -> "capture"
          end
        end

      assert states == row["states"]
      Activity.set_sink({__MODULE__, self()})
      assert Sms.send("recipient", "hello").id == "forwarded" == row["forwarded"]
      for event <- row["events"], do: assert_received({:status, ^event})
      refute_received {:status, _}
    end
  end
end
