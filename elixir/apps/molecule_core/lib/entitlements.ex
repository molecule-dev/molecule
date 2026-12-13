defmodule Molecule.Database.PlanMigration do
  use Ecto.Migration

  def change do
    alter table(:molecule_users) do
      add(:plan_key, :string)
      add(:plan_expires_at, :string)
      add(:is_anonymous, :boolean, default: false, null: false)
    end
  end
end

defmodule Molecule.Entitlements do
  @moduledoc "Ordered subscription tiers, expiring plan cache and Plug authorization."
  use Agent
  import Plug.Conn
  alias Molecule.{Bond, Database}
  @callback find_tier(term(), String.t() | nil) :: map()
  @callback get_default_tier(term()) :: map()
  @callback get_all_tiers(term()) :: list()
  @callback get_category_rank(term(), String.t()) :: integer() | nil
  @callback get_next_category(term(), String.t()) :: String.t() | nil
  alias Molecule.Entitlements.Registry

  def define_tiers(%{tiers: tiers, defaultPlanKey: key, categoryOrder: order}) do
    default = Map.fetch(Map.new(tiers), key)

    unless match?({:ok, _}, default),
      do:
        raise(ArgumentError, ~s(defineTiers: defaultPlanKey "#{key}" not found in tiers record.))

    ranks = order |> Enum.with_index() |> Map.new()

    all =
      for {name, tier} <- tiers do
        unless Map.has_key?(ranks, tier.category),
          do:
            raise(
              ArgumentError,
              ~s(defineTiers: tier "#{name}" has category "#{tier.category}" which is not in categoryOrder.)
            )

        tier
      end

    {Registry,
     %{tiers: Map.new(tiers), default: elem(default, 1), order: order, ranks: ranks, all: all}}
  end

  def set_provider(provider), do: Bond.bond("entitlements", provider)
  def has_provider?, do: Bond.bonded?("entitlements")

  def get_provider,
    do:
      Bond.get("entitlements") ||
        raise(
          ArgumentError,
          "Entitlements provider not configured. Call setProvider(tierRegistry) at startup."
        )

  defp lookup(name, args \\ []) do
    {mod, config} = get_provider()
    apply(mod, name, [config | args])
  end

  def start_link(_),
    do:
      Agent.start_link(
        fn ->
          %{
            ttlMs: 300_000,
            maxEntries: 50000,
            loader: &load/1,
            effectivePlanKeyResolver: nil,
            entries: %{},
            order: :gb_trees.empty(),
            generation: 0
          }
        end,
        name: __MODULE__
      )

  defp load(id) do
    if u = Database.repo().get(Molecule.Accounts.User, id),
      do: %{planKey: u.plan_key, planExpiresAt: u.plan_expires_at, isAnonymous: u.is_anonymous}
  end

  def configure_plan_cache(options \\ %{}) do
    opts =
      options
      |> Map.take([:ttlMs, :maxEntries, :loader, :effectivePlanKeyResolver])
      |> Map.reject(fn {k, v} -> is_nil(v) and k != :effectivePlanKeyResolver end)

    Agent.update(__MODULE__, &Map.merge(&1, opts))
  end

  def clear_plan_cache,
    do:
      Agent.update(
        __MODULE__,
        &%{&1 | entries: %{}, order: :gb_trees.empty(), generation: &1.generation + 1}
      )

  def plan_cache_size, do: Agent.get(__MODULE__, &map_size(&1.entries))

  defp remove(s, id) do
    case Map.pop(s.entries, id) do
      {nil, _} -> s
      {{index, _, _}, entries} -> %{s | entries: entries, order: :gb_trees.delete(index, s.order)}
    end
  end

  def invalidate_cached_plan_key(id),
    do: Agent.update(__MODULE__, fn s -> remove(%{s | generation: s.generation + 1}, id) end)

  def sweep_expired_plan_cache_entries do
    now = System.system_time(:millisecond)

    Agent.update(__MODULE__, fn s ->
      Enum.reduce(s.entries, s, fn {id, {_, expiry, _}}, state ->
        if expiry <= now, do: remove(state, id), else: state
      end)
    end)
  end

  def get_cached_plan_key(id), do: get_cached_plan_state(id).planKey

  def get_cached_plan_state(id) do
    now = System.system_time(:millisecond)

    case Agent.get(__MODULE__, fn s ->
           case s.entries[id] do
             {_, expiry, state} when expiry > now -> {:cached, state}
             _ -> {:load, s.loader, s.effectivePlanKeyResolver, s.generation}
           end
         end) do
      {:cached, state} ->
        state

      {:load, loader, resolve, generation} ->
        user = loader.(id) || %{}
        date = user[:planExpiresAt]
        expiry = timestamp(date)

        plan =
          cond do
            user[:isAnonymous] ->
              "anonymous"

            true ->
              key = if expiry && expiry < now, do: nil, else: user[:planKey]
              if resolve, do: resolve.(key, date, id), else: key
          end

        state = %{planKey: plan, planExpiresAt: date}

        Agent.update(__MODULE__, fn s ->
          if generation == s.generation do
            s =
              if map_size(s.entries) >= s.maxEntries and map_size(s.entries) > 0,
                do: remove(s, elem(:gb_trees.smallest(s.order), 1)),
                else: s

            limit = now + s.ttlMs

            until =
              if plan not in [nil, "anonymous", ""] and is_number(expiry) and expiry > now,
                do: min(expiry, limit),
                else: limit

            index =
              case s.entries[id] do
                nil -> System.unique_integer([:positive, :monotonic])
                {i, _, _} -> i
              end

            %{
              s
              | entries: Map.put(s.entries, id, {index, until, state}),
                order: :gb_trees.enter(index, id, s.order)
            }
          else
            s
          end
        end)

        state
    end
  end

  defp timestamp(s) when is_binary(s) do
    case DateTime.from_iso8601(s) do
      {:ok, date, _} ->
        DateTime.to_unix(date, :millisecond)

      _ ->
        case Date.from_iso8601(s) do
          {:ok, date} -> DateTime.new!(date, ~T[00:00:00]) |> DateTime.to_unix(:millisecond)
          _ -> nil
        end
    end
  end

  defp timestamp(_), do: nil

  def build_limit_error(o) do
    next = lookup(:get_next_category, [o.category])
    signup = o.category == "anonymous"

    upgraded =
      with true <- is_binary(next),
           f when is_function(f, 1) <- o[:resolveUpgradedLimit],
           tier when is_map(tier) <- Enum.find(lookup(:get_all_tiers), &(&1.category == next)),
           limit when is_number(limit) <- f.(tier.limits),
           do: limit,
           else: (_ -> nil)

    action = if signup, do: "Create a free account", else: "Upgrade your plan"
    msg = o[:message] || "Limit reached (#{o.currentLimit}). #{action} for more."

    body = %{
      error: msg,
      limitType: o.limitType,
      currentLimit: o.currentLimit,
      upgradedLimit: upgraded,
      currentTier: o.category,
      upgradeTier: next,
      requiresSignup: signup
    }

    if o[:retryAfter], do: Map.put(body, :retryAfter, o.retryAfter), else: body
  end

  defp uid(conn),
    do: get_in(conn.assigns, [:session, :userId]) || (conn.assigns[:user] && conn.assigns.user.id)

  def get_effective_tier(conn) do
    if id = uid(conn),
      do: lookup(:find_tier, [get_cached_plan_key(id)]),
      else: lookup(:get_default_tier)
  end

  defp deny(conn, status, body),
    do:
      conn
      |> put_resp_content_type("application/json")
      |> send_resp(status, Jason.encode!(body))
      |> halt()

  defp check(fun) do
    fn conn ->
      if id = uid(conn),
        do: fun.(conn, id, get_effective_tier(conn)),
        else: deny(conn, 401, %{error: "Authentication required."})
    end
  end

  def require_category(categories),
    do:
      check(fn conn, _, tier ->
        if tier.category in List.wrap(categories),
          do: conn,
          else:
            deny(
              conn,
              403,
              build_limit_error(%{
                category: tier.category,
                currentLimit: 0,
                limitType: "category"
              })
            )
      end)

  def require_category_at_least(minimum),
    do:
      check(fn conn, _, tier ->
        rank = lookup(:get_category_rank, [tier.category])
        required = lookup(:get_category_rank, [minimum])

        if rank && required && rank >= required,
          do: conn,
          else:
            deny(
              conn,
              403,
              build_limit_error(%{
                category: tier.category,
                currentLimit: rank || 0,
                limitType: "categoryAtLeast"
              })
            )
      end)

  def enforce_limit(opts),
    do:
      check(fn conn, id, tier ->
        limit = opts.getLimit.(tier.limits)

        if opts.getCurrent.(id, conn) < limit,
          do: conn,
          else:
            deny(
              conn,
              opts[:status] || 403,
              build_limit_error(%{
                category: tier.category,
                currentLimit: limit,
                limitType: opts.limitType,
                resolveUpgradedLimit: opts.getLimit
              })
            )
      end)
end

defmodule Molecule.Entitlements.Registry do
  @behaviour Molecule.Entitlements
  def find_tier(reg, key), do: reg.tiers[key] || reg.default
  def get_default_tier(reg), do: reg.default
  def get_all_tiers(reg), do: reg.all
  def get_category_rank(reg, category), do: reg.ranks[category]

  def get_next_category(reg, category) do
    if i = reg.ranks[category], do: Enum.at(reg.order, i + 1)
  end
end
