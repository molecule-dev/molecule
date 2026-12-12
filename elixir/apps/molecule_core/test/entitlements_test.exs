defmodule Molecule.EntitlementsTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn
  alias Molecule.{Bond, Entitlements}

  @options %{
    tiers: [
      {"guest", %{category: "anonymous", limits: %{items: 1}}},
      {"basic", %{category: "free", limits: %{items: 5}}},
      {"subscription", %{category: "paid", limits: %{items: 50}}}
    ],
    defaultPlanKey: "basic",
    categoryOrder: ~w(anonymous free paid)
  }
  defp json(data), do: Jason.decode!(Jason.encode!(data))

  setup do
    original = Bond.get("entitlements")
    cache = Agent.get(Entitlements, & &1)
    Bond.unbond("entitlements")
    Entitlements.clear_plan_cache()

    on_exit(fn ->
      Agent.update(Entitlements, fn _ -> cache end)
      if original, do: Entitlements.set_provider(original), else: Bond.unbond("entitlements")
    end)
  end

  test "published tier registry, plan cache, upgrade payloads and Plug limits" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/entitlements.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    [missing, bad, order] = ref["failures"]
    refute Entitlements.has_provider?()
    assert_raise ArgumentError, missing, &Entitlements.get_provider/0

    assert_raise ArgumentError, bad, fn ->
      Entitlements.define_tiers(%{@options | defaultPlanKey: "bad"})
    end

    assert_raise ArgumentError, order, fn ->
      Entitlements.define_tiers(%{@options | categoryOrder: ["anonymous", "paid"]})
    end

    Entitlements.set_provider(Entitlements.define_tiers(@options))
    assert Entitlements.has_provider?()

    loader = fn id ->
      send(self(), {:read, ["users", id]})
      u = ref["users"][id]
      %{isAnonymous: u["isAnonymous"], planKey: u["planKey"], planExpiresAt: u["planExpiresAt"]}
    end

    Entitlements.configure_plan_cache(%{
      maxEntries: 2,
      loader: loader,
      effectivePlanKeyResolver: fn key, _, id ->
        if id == "trial", do: "subscription", else: key
      end
    })

    for [id, state, size] <- ref["cache"] do
      assert json(Entitlements.get_cached_plan_state(id)) == state
      assert Entitlements.plan_cache_size() == size
    end

    for entry <- ref["initial"] do
      assert_received {:read, actual}
      assert actual == entry
    end

    refute_received {:read, _}
    Entitlements.clear_plan_cache()

    plugs = [
      Entitlements.require_category(["paid", "free"]),
      Entitlements.require_category_at_least("paid"),
      Entitlements.require_category_at_least("missing"),
      Entitlements.enforce_limit(%{
        limitType: "items",
        getLimit: & &1.items,
        getCurrent: fn _, _ -> 5 end,
        status: 429
      })
    ]

    for row <- ref["cases"] do
      c = conn(:get, "/") |> assign(:session, %{userId: row["id"]})
      assert json(Entitlements.get_effective_tier(c)) == row["tier"]
      assert length(row["result"]) == length(plugs)

      for {plug, expected} <- Enum.zip(plugs, row["result"]) do
        response = plug.(c)

        if expected["next"] do
          refute response.halted
        else
          assert response.halted
          assert response.status == expected["status"]
          assert Jason.decode!(response.resp_body) == expected["body"]
        end
      end
    end

    for expected <- ref["limits"] do
      assert json(
               Entitlements.build_limit_error(%{
                 category: expected["currentTier"],
                 currentLimit: 5,
                 retryAfter: 0,
                 resolveUpgradedLimit: & &1.items,
                 limitType: "items"
               })
             ) == expected
    end
  end

  test "database plan changes become visible on invalidation and expiry" do
    repo = Molecule.Database.repo()
    id = Ecto.UUID.generate()
    u = repo.insert!(%Molecule.Accounts.User{id: id, plan_key: "basic"})

    try do
      assert Entitlements.get_cached_plan_key(id) == "basic"
      repo.update!(Ecto.Changeset.change(u, plan_key: "paid"))
      assert Entitlements.get_cached_plan_key(id) == "basic"
      Entitlements.invalidate_cached_plan_key(id)
      Entitlements.configure_plan_cache(%{ttlMs: 0})
      assert Entitlements.get_cached_plan_key(id) == "paid"
      Entitlements.sweep_expired_plan_cache_entries()
      assert Entitlements.plan_cache_size() == 0
    after
      repo.delete!(u)
    end
  end
end
