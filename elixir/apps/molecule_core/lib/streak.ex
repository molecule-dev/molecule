defmodule Molecule.Database.StreakMigration do
  use Ecto.Migration

  def change do
    create table(:streaks, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:user_id, :string, null: false)
      add(:activity_kind, :string, null: false)
      add(:current_streak, :integer, null: false)
      add(:longest_streak, :integer, null: false)
      add(:last_activity_date, :string)
      add(:freezes_used, :integer, null: false)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end

    create(unique_index(:streaks, [:user_id, :activity_kind]))
  end
end

defmodule Molecule.Streak do
  @moduledoc "Rolling UTC activity windows and per-user freeze budgets."
  use Agent
  require Logger
  alias Molecule.Database, as: DB
  def start_link(_), do: Agent.start_link(fn -> nil end, name: __MODULE__)

  def set_config_resolver(fun) when is_function(fun, 1),
    do: Agent.update(__MODULE__, fn _ -> fun end)

  def get_config_resolver, do: Agent.get(__MODULE__, & &1)
  def clear_config_resolver, do: Agent.get_and_update(__MODULE__, &{not is_nil(&1), nil})

  def resolve_config(uid, kind) do
    if fun = get_config_resolver() do
      fun.(%{activityKind: kind, userId: uid})
      |> Map.take(~w(reset_after_hours freezes_per_period))
      |> Map.put("activity_kind", kind)
    else
      %{"activity_kind" => kind}
    end
  rescue
    _ ->
      Logger.warning("streak config resolver threw, using platform defaults")
      %{"activity_kind" => kind}
  end

  defp stamp(%DateTime{} = dt),
    do:
      dt
      |> DateTime.to_unix(:millisecond)
      |> DateTime.from_unix!(:millisecond)
      |> DateTime.to_iso8601()

  defp stamp(s) when is_binary(s), do: s
  defp time(%DateTime{} = dt), do: DateTime.to_unix(dt, :millisecond)

  defp time(s) do
    {:ok, dt, _} = DateTime.from_iso8601(s)
    time(dt)
  end

  defp now, do: DateTime.utc_now(:millisecond)

  defp blank(uid, kind),
    do: %{
      "user_id" => uid,
      "activity_kind" => kind,
      "current_streak" => 0,
      "longest_streak" => 0,
      "last_activity_date" => nil,
      "freezes_used" => 0
    }

  def initial_state(uid, kind, at),
    do:
      Map.merge(blank(uid, kind), %{
        "current_streak" => 1,
        "longest_streak" => 1,
        "last_activity_date" => stamp(at)
      })

  defp result(state, freeze \\ false, reset \\ false),
    do: %{"state" => state, "freezeConsumed" => freeze, "reset" => reset}

  defp window(config), do: (config["reset_after_hours"] || 24) * 3_600_000
  defp available(s, c), do: s["freezes_used"] < (c["freezes_per_period"] || 0)

  def compute_streak_update(prev, c, at) do
    if prev["last_activity_date"] do
      delta = time(at) - time(prev["last_activity_date"])
      limit = window(c)
      next = Map.put(prev, "last_activity_date", stamp(at))

      cond do
        delta < 0 ->
          result(prev)

        delta < limit ->
          result(next)

        delta < 2 * limit or available(prev, c) ->
          freeze = delta >= 2 * limit
          n = prev["current_streak"] + 1

          result(
            %{
              next
              | "current_streak" => n,
                "longest_streak" => max(n, prev["longest_streak"]),
                "freezes_used" => prev["freezes_used"] + if(freeze, do: 1, else: 0)
            },
            freeze
          )

        true ->
          result(%{next | "current_streak" => 1, "freezes_used" => 0}, false, true)
      end
    else
      result(initial_state(prev["user_id"] || "", c["activity_kind"], at))
    end
  end

  def consume_freeze_update(prev, c) do
    if available(prev, c),
      do: result(Map.update!(prev, "freezes_used", &(&1 + 1)), true),
      else: result(prev)
  end

  def stale?(state, c, at \\ now()),
    do:
      not is_nil(state["last_activity_date"]) and
        time(at) - time(state["last_activity_date"]) >= 2 * window(c)

  defp filter(uid, kind),
    do:
      for(
        {key, value} <- [{"user_id", uid}, {"activity_kind", kind}],
        do: %{"field" => key, "operator" => "=", "value" => value}
      )

  def get_streak(uid, kind) do
    empty = blank(uid, kind)

    case DB.find_one("streaks", filter(uid, kind)) do
      nil -> empty
      row -> Map.take(row, Map.keys(empty))
    end
  end

  defp mutate(uid, kind, create, fun) do
    DB.with_transaction(fn ->
      ts = stamp(now())
      where = filter(uid, kind)

      if create do
        DB.repo().insert_all(
          "streaks",
          [
            %{
              id: Ecto.UUID.generate(),
              user_id: uid,
              activity_kind: kind,
              current_streak: 0,
              longest_streak: 0,
              freezes_used: 0,
              createdAt: ts,
              updatedAt: ts
            }
          ],
          on_conflict: :nothing
        )
      end

      DB.update_many("streaks", where, %{"updatedAt" => ts})
      previous = get_streak(uid, kind)
      r = fun.(previous)

      if previous != r["state"],
        do: DB.update_many("streaks", where, Map.drop(r["state"], ~w(user_id activity_kind)))

      r
    end)
  end

  def record_activity(uid, c, at \\ now()),
    do: mutate(uid, c["activity_kind"], true, &compute_streak_update(&1, c, at))

  def consume_freeze(uid, c) do
    mutate(uid, c["activity_kind"], false, fn s ->
      if s["last_activity_date"], do: consume_freeze_update(s, c), else: result(s)
    end)
  end

  def audit_streak(uid, c, at \\ now()) do
    r =
      mutate(uid, c["activity_kind"], false, fn s ->
        if stale?(s, c, at),
          do: result(%{s | "current_streak" => 0, "freezes_used" => 0}, false, true),
          else: result(s)
      end)

    r["reset"]
  end
end
