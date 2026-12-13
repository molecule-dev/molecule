defmodule Molecule.Database.BookmarkMigration do
  use Ecto.Migration

  def change do
    create table(:bookmarks, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:userId, :string, size: 64, null: false)
      add(:resourceType, :string, null: false)
      add(:resourceId, :string, null: false)
      add(:folder, :string)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end

    create(unique_index(:bookmarks, [:userId, :resourceType, :resourceId]))
  end
end

defmodule Molecule.Bookmarks do
  @moduledoc "Bookmarks isolated by owner and resource identity."
  alias Molecule.Database, as: DB
  @table "bookmarks"
  defp eq(k, v), do: %{"field" => k, "operator" => "=", "value" => v}

  defp identity(uid, type, id),
    do: [eq("userId", uid), eq("resourceType", type), eq("resourceId", id)]

  def add(uid, type, id, folder \\ nil) do
    where = identity(uid, type, id)
    DB.find_one(@table, where) || insert(where, folder)
  end

  defp insert(where, folder) do
    now = DateTime.to_iso8601(DateTime.utc_now(:millisecond))

    props =
      Map.new(where, &{&1["field"], &1["value"]})
      |> Map.merge(%{"folder" => folder, "createdAt" => now, "updatedAt" => now})

    DB.create(@table, props).data
  rescue
    error -> DB.find_one(@table, where) || reraise(error, __STACKTRACE__)
  end

  def remove(uid, type, id) do
    DB.delete_many(@table, identity(uid, type, id))
    :ok
  end

  def bookmarked?(uid, type, id), do: DB.find_one(@table, identity(uid, type, id)) != nil

  def folders(uid) do
    DB.find_many(@table, %{"where" => [eq("userId", uid)], "select" => ["folder"]})
    |> Enum.map(& &1["folder"])
    |> Enum.reject(&(&1 in [nil, ""]))
    |> Enum.uniq()
    |> Enum.sort_by(&:unicode.characters_to_binary(&1, :utf8, :utf16))
  end

  def list(uid, opts \\ %{}) do
    where = [
      eq("userId", uid)
      | for(k <- ~w(resourceType folder), opts[k] not in [nil, ""], do: eq(k, opts[k]))
    ]

    Molecule.Resource.Page.fetch(@table, where, opts)
  end
end
