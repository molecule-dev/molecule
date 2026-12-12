defmodule Molecule.BalancerTest do
  use ExUnit.Case
  alias Molecule.UpstreamBalancer, as: Balancer
  alias Balancer.Default

  test "published round robin, retry avoidance, draining and cooldown boundaries" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/balancer.mjs", __DIR__)])
    n = Jason.decode!(raw)
    {:ok, clock} = Agent.start_link(fn -> 1000 end)

    pid =
      start_supervised!(
        {Default, now: fn -> Agent.get(clock, & &1) end, failure_cooldown_ms: 20.9}
      )

    on_exit(fn -> Molecule.Bond.unbond("upstream-balancer") end)
    Balancer.set_provider(Default, pid)
    assert n["default"] == Default.default_cooldown_ms()
    assert n["name"] == Default.name()
    assert n["key"] == Default.upstream_key(%{host: "a", port: 80})

    for [op, args, expected] <- n["ops"] do
      case op do
        "advance" ->
          Agent.update(clock, &(&1 + hd(args)))

        _ ->
          fun = String.to_existing_atom(Macro.underscore(op))

          if is_binary(expected),
            do: assert_raise(ArgumentError, expected, fn -> apply(Balancer, fun, args) end),
            else: assert(apply(Balancer, fun, args) == expected)
      end
    end

    Agent.stop(clock)
  end
end
