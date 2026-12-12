defmodule Molecule.Database.TagMigration do
  use Ecto.Migration

  def change do
    create table(:tags, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:name, :string, size: 100, null: false)
      add(:slug, :string, size: 120, null: false)
      add(:color, :string, size: 7)
      add(:description, :text)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end

    create(unique_index(:tags, [:slug]))

    create table(:resource_tags, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:tagId, references(:tags, type: :string, on_delete: :delete_all), null: false)
      add(:resourceType, :string, size: 50, null: false)
      add(:resourceId, :string, null: false)
      add(:createdAt, :string, null: false)
    end

    create(index(:resource_tags, [:resourceType, :resourceId]))
    create(unique_index(:resource_tags, [:tagId, :resourceType, :resourceId]))
  end
end

defmodule Molecule.Tags do
  @moduledoc "Administrator-managed tags and resource associations authorized by the owning resource."
  alias Molecule.Database, as: DB
  alias Molecule.Slug
  import Ecto.Query

  def register(type, resolver) when is_function(resolver, 1),
    do: :persistent_term.put({__MODULE__, type}, resolver)

  def resolver(type), do: :persistent_term.get({__MODULE__, type}, nil)
  def unregister(type), do: :persistent_term.erase({__MODULE__, type})

  def clear do
    for {{__MODULE__, type}, _} <- :persistent_term.get(), do: unregister(type)
    :ok
  end

  def authorized?(type, id, uid) do
    resolver(type).(%{resourceType: type, resourceId: id, userId: uid}) === true
  catch
    _, _ -> false
  end

  def admin?(%{"userId" => uid} = claims) when is_binary(uid) and uid != "" do
    claims["isAdmin"] === true or claims["role"] == "admin" or
      (is_list(claims["roles"]) and "admin" in claims["roles"]) or
      (is_list(claims["permissions"]) and
         Enum.any?(claims["permissions"], &(&1 in ["admin", "tag:manage"]))) or
      Molecule.Permissions.can("user:" <> uid, "manage", "tag") === true
  catch
    _, _ -> false
  end

  def admin?(_), do: false
  defp eq(k, v), do: %{"field" => k, "operator" => "=", "value" => v}
  defp now, do: DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()
  def get(id), do: DB.find_by_id("tags", id)
  def list, do: DB.find_many("tags", %{"orderBy" => [%{"field" => "name", "direction" => "asc"}]})

  def popular(limit) do
    query =
      from(t in "tags",
        left_join: rt in "resource_tags",
        on: rt.tagId == t.id,
        group_by: [t.id, t.name, t.slug, t.color],
        order_by: [desc: count(rt.id), asc: t.name],
        limit: ^limit,
        select: %{id: t.id, name: t.name, slug: t.slug, color: t.color, count: count(rt.id)}
      )

    DB.repo().all(query)
  end

  def resources(slug, type) do
    if tag = DB.find_one("tags", [eq("slug", slug)]) do
      where =
        [eq("tagId", tag["id"])] ++
          if(type in [nil, ""], do: [], else: [eq("resourceType", type)])

      rows =
        DB.find_many("resource_tags", %{
          "where" => where,
          "orderBy" => [%{"field" => "createdAt", "direction" => "desc"}]
        })

      %{
        tag: tag,
        resources:
          Enum.map(rows, fn row ->
            %{
              resourceType: row["resourceType"],
              resourceId: row["resourceId"],
              taggedAt: row["createdAt"]
            }
          end)
      }
    end
  end

  def create(data) do
    name = String.trim(data["name"] || "")
    opts = %{"maxLength" => 255}

    cond do
      name == "" ->
        :required

      Slug.slugify(name, opts) == "" ->
        :invalid

      true ->
        slug = Slug.unique_in_table("tags", "slug", name, opts)
        time = now()

        DB.create("tags", %{
          "slug" => slug,
          "name" => name,
          "description" => data["description"],
          "color" => data["color"],
          "createdAt" => time,
          "updatedAt" => time
        }).data
    end
  end

  def update(id, data) do
    if get(id),
      do:
        DB.update_by_id(
          "tags",
          id,
          Map.put(Map.take(data, ~w(name description color)), "updatedAt", now())
        ).data
  end

  def delete(id), do: DB.delete_by_id("tags", id).affected > 0

  defp association(type, id, tag),
    do: [eq("tagId", tag), eq("resourceType", type), eq("resourceId", id)]

  def add(type, id, tag) do
    DB.with_transaction(fn ->
      if DB.update_many("tags", [eq("id", tag)], %{"id" => tag}).affected > 0 or get(tag) != nil do
        if row = DB.find_one("resource_tags", association(type, id, tag)) do
          {200, row}
        else
          {201,
           DB.create("resource_tags", %{
             "tagId" => tag,
             "resourceType" => type,
             "resourceId" => id,
             "createdAt" => now()
           }).data}
        end
      end
    end)
  end

  def remove(type, id, tag),
    do: DB.delete_many("resource_tags", association(type, id, tag)).affected > 0
end
