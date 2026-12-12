defmodule Molecule.Database.ReviewMigration do
  use Ecto.Migration

  def change do
    create table(:reviews, primary_key: false) do
      add(:id, :string, primary_key: true)

      add(:userId, references(:molecule_users, type: :string, on_delete: :delete_all),
        null: false
      )

      add(:resourceType, :string, null: false)
      add(:resourceId, :string, null: false)
      add(:title, :string, null: false)
      add(:body, :text, null: false)
      add(:rating, :integer, null: false)
      add(:helpful, :integer, null: false)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end

    create(index(:reviews, [:resourceType, :resourceId]))

    create table(:review_helpful, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:reviewId, references(:reviews, type: :string, on_delete: :delete_all), null: false)
      add(:userId, :string, null: false)
    end

    create(unique_index(:review_helpful, [:reviewId, :userId]))
  end
end

defmodule Molecule.Reviews do
  @moduledoc "Resource reviews, rating distributions and idempotent votes."
  alias Molecule.Database, as: DB
  defp eq(k, v), do: %{"field" => k, "operator" => "=", "value" => v}
  defp target(type, id), do: [eq("resourceType", type), eq("resourceId", id)]
  defp owner(id, uid), do: [eq("id", id), eq("userId", uid)]
  defp time, do: DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()
  defp fields(data), do: Map.take(data, ~w(title body rating))

  def create(type, id, uid, data) do
    now = time()

    props =
      Map.merge(fields(data), %{
        "resourceType" => type,
        "resourceId" => id,
        "userId" => uid,
        "helpful" => 0,
        "createdAt" => now,
        "updatedAt" => now
      })

    DB.create("reviews", props).data
  end

  def get(id), do: DB.find_by_id("reviews", id)

  def update(id, uid, data) do
    if DB.find_one("reviews", owner(id, uid)),
      do: DB.update_by_id("reviews", id, Map.put(fields(data), "updatedAt", time())).data
  end

  def delete(id, uid), do: DB.delete_many("reviews", owner(id, uid)).affected > 0

  def list(type, id, opts \\ %{}) do
    field =
      if opts["sortBy"] in ~w(createdAt rating helpful), do: opts["sortBy"], else: "createdAt"

    direction = if opts["sortDirection"] == "asc", do: "asc", else: "desc"
    Molecule.Resource.Page.fetch("reviews", target(type, id), opts, field, direction)
  end

  def average(type, id) do
    counts =
      for rating <- 1..5,
          into: %{},
          do: {rating, DB.count("reviews", [eq("rating", rating) | target(type, id)])}

    count = Enum.sum(Map.values(counts))
    sum = Enum.sum(for {n, total} <- counts, do: n * total)

    %{
      count: count,
      distribution: counts,
      average: if(count == 0, do: 0, else: round(sum * 10 / count) / 10)
    }
  end

  def helpful(id, uid) do
    DB.with_transaction(fn ->
      # Lock the target before reading votes so concurrent voters cannot lose increments.
      if DB.update_many("reviews", [eq("id", id)], %{"id" => id}).affected > 0 or get(id) do
        where = [eq("reviewId", id), eq("userId", uid)]

        unless DB.find_one("review_helpful", where) do
          DB.create("review_helpful", %{"reviewId" => id, "userId" => uid})

          DB.update_by_id("reviews", id, %{
            "helpful" => DB.count("review_helpful", [eq("reviewId", id)])
          })
        end
      end

      :ok
    end)
  end
end
