defmodule Molecule.Database.FollowMigration do
  use Ecto.Migration

  def change do
    create table(:follows, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:followerId, :string, size: 64, null: false)
      add(:targetType, :string, null: false)
      add(:targetId, :string, null: false)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end

    create(unique_index(:follows, [:followerId, :targetType, :targetId]))
    create(index(:follows, [:targetType, :targetId]))
  end
end

defmodule Molecule.Follows do
  @moduledoc "Follower relationships, counts and set membership by target type."
  alias Molecule.Database, as: DB
  alias Molecule.Resource.Page
  @table "follows"
  defp eq(k, v), do: %{"field" => k, "operator" => "=", "value" => v}
  defp owner(uid), do: eq("followerId", uid)
  defp target(type, id), do: [eq("targetType", type), eq("targetId", id)]
  defp identity(uid, type, id), do: [owner(uid) | target(type, id)]

  def follow(uid, type, id) do
    where = identity(uid, type, id)
    DB.find_one(@table, where) || insert(where)
  end

  defp insert(where) do
    now = DateTime.to_iso8601(DateTime.utc_now(:millisecond))

    props =
      Map.new(where, &{&1["field"], &1["value"]})
      |> Map.merge(%{"createdAt" => now, "updatedAt" => now})

    DB.create(@table, props).data
  rescue
    error -> DB.find_one(@table, where) || reraise(error, __STACKTRACE__)
  end

  def unfollow(uid, type, id) do
    DB.delete_many(@table, identity(uid, type, id))
    :ok
  end

  def following?(uid, _, _) when uid in [nil, ""], do: false
  def following?(uid, type, id), do: DB.find_one(@table, identity(uid, type, id)) != nil
  def followed_ids(uid, _, ids) when uid in [nil, ""] or ids == [], do: MapSet.new()

  def followed_ids(uid, type, ids) do
    where = [
      owner(uid),
      eq("targetType", type),
      %{"field" => "targetId", "operator" => "in", "value" => Enum.uniq(ids)}
    ]

    DB.find_many(@table, %{"where" => where, "select" => ["targetId"]})
    |> MapSet.new(& &1["targetId"])
  end

  def following(uid, opts \\ %{}), do: Page.fetch(@table, [owner(uid)], opts)
  def followers(type, id, opts \\ %{}), do: Page.fetch(@table, target(type, id), opts)
  def following_count(uid), do: DB.count(@table, [owner(uid)])
  def follower_count(type, id), do: DB.count(@table, target(type, id))
end
