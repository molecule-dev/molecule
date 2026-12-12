defmodule Molecule.LeadershipTest do
  use ExUnit.Case
  alias Molecule.InstanceLeadership.PostgreSQL, as: Leader

  defp probe(id) do
    {raw, 0} =
      System.cmd("node", [
        Path.expand("../../../reference/leadership.mjs", __DIR__),
        to_string(id)
      ])

    raw |> String.split("RESULT") |> List.last() |> String.split("\n") |> hd() |> Jason.decode!()
  end

  @tag :live
  test "published PostgreSQL leadership contends with OTP sessions and recovers after loss without reviving stopped owners" do
    id = :rand.uniform(2_000_000_000)

    start = fn delay ->
      start_supervised!(
        {Leader,
         [
           connection_string: "postgres://postgres:postgres@127.0.0.1:5432/postgres",
           lock_id: id,
           retry_ms: delay
         ]},
        id: make_ref()
      )
    end

    first = start.(2000)
    second = start.(50)
    owner = self()

    callbacks = fn pid ->
      %{
        on_acquired: fn -> send(owner, {:acquired, pid}) end,
        on_lost: fn -> send(owner, {:lost, pid}) end
      }
    end

    refute Leader.is_leader(first)
    Leader.acquire(first, callbacks.(first))
    assert_receive {:acquired, ^first}, 4000
    Leader.acquire(first, callbacks.(first))
    Leader.acquire(second, callbacks.(second))
    assert %{"acquired" => false, "before" => "follower", "after" => "stopped"} = probe(id)
    assert Leader.state(first) == "leader"
    assert Leader.state(second) == "follower"
    refute_received {:acquired, _}
    send(first, {:beat, :sys.get_state(first).conn})
    assert Leader.is_leader(first)
    Process.exit(:sys.get_state(first).conn, :kill)
    assert_receive {:lost, ^first}, 2000
    assert_receive {:acquired, ^second}, 2000
    assert Leader.state(first) == "follower"
    assert Leader.is_leader(second)
    assert :ok = Leader.release(first)
    assert :ok = Leader.release(second)
    Leader.acquire(first, callbacks.(first))
    assert Leader.state(first) == "stopped"
    assert Leader.state(second) == "stopped"

    assert %{
             "acquired" => true,
             "before" => "follower",
             "during" => "leader",
             "after" => "stopped"
           } = probe(id)

    refute_received {:acquired, _}
    refute_received {:lost, _}
  end
end
