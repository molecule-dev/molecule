defmodule Molecule.Database.ReactionMigration do
  use Ecto.Migration

  def change do
    create table(:reactions, primary_key: false) do
      add(:id, :string, primary_key: true)

      add(:userId, references(:molecule_users, type: :string, on_delete: :delete_all),
        null: false
      )

      add(:resourceType, :string, size: 128, null: false)
      add(:resourceId, :string, null: false)
      add(:type, :string, size: 50, null: false)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end

    create(unique_index(:reactions, [:resourceType, :resourceId, :userId, :type]))
  end
end

defmodule Molecule.Reactions do
  @moduledoc "Reactions scoped to a session actor and a resource policy."
  alias Molecule.Database, as: DB
  alias Molecule.Bond
  def default_types, do: ~w(like love laugh wow sad angry)

  def register(type, policy) when is_function(policy, 1),
    do: Bond.bond_named("reaction-policy", type, policy)

  def unregister(type), do: Bond.unbond("reaction-policy", type)
  def clear_policies, do: Bond.unbond_all("reaction-policy")
  def policies?, do: map_size(Bond.get_all("reaction-policy")) > 0
  def policy(type), do: Bond.get("reaction-policy", type) || Bond.get("reaction-policy", "*")

  def allowed?(type, id, action, uid) do
    policies = Bond.get_all("reaction-policy")

    case policies[type] || policies["*"] do
      nil -> map_size(policies) == 0
      fun -> fun.(%{resourceType: type, resourceId: id, action: action, viewerId: uid}) == true
    end
  end

  defp eq(k, v), do: %{"field" => k, "operator" => "=", "value" => v}
  defp target(type, id), do: [eq("resourceType", type), eq("resourceId", id)]
  defp owner(type, id, uid), do: [eq("userId", uid) | target(type, id)]

  def add(type, id, uid, kind) do
    where = [eq("type", kind) | owner(type, id, uid)]

    DB.with_transaction(fn ->
      if allowed?(type, id, :create, uid) do
        DB.find_one("reactions", where) || insert(where)
      else
        :denied
      end
    end)
  rescue
    e in [MyXQL.Error, Postgrex.Error, Exqlite.Error] ->
      if allowed?(type, id, :create, uid),
        do:
          DB.find_one("reactions", [eq("type", kind) | owner(type, id, uid)]) ||
            reraise(e, __STACKTRACE__),
        else: :denied
  end

  defp insert(where) do
    now = DateTime.to_iso8601(DateTime.utc_now(:millisecond))

    props =
      Map.new(where, &{&1["field"], &1["value"]})
      |> Map.merge(%{"createdAt" => now, "updatedAt" => now})

    DB.create("reactions", props).data
  end

  def remove(type, id, uid, kind \\ nil) do
    where = owner(type, id, uid) ++ if(kind in [nil, ""], do: [], else: [eq("type", kind)])
    DB.delete_many("reactions", where)
    :ok
  end

  def for_user(type, id, uid), do: DB.find_many("reactions", %{"where" => owner(type, id, uid)})

  def counts(type, id),
    do:
      DB.find_many("reactions", %{"where" => target(type, id)})
      |> Enum.frequencies_by(& &1["type"])

  def summary(type, id, uid \\ nil) do
    where = target(type, id)

    rows =
      DB.find_many("reactions", %{
        "where" => where,
        "orderBy" => [%{"field" => "createdAt", "direction" => "asc"}]
      })

    types = for row <- rows, uid && uid == row["userId"], do: row["type"]

    %{
      total: DB.count("reactions", where),
      counts: Enum.frequencies_by(rows, & &1["type"]),
      userReactions: types
    }
  end
end
