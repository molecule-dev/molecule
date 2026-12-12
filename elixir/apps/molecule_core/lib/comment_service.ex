defmodule Molecule.Database.ThreadMigration do
  use Ecto.Migration

  def change do
    create table(:comments, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:userId, references(:molecule_users, type: :string, on_delete: :delete_all))
      add(:resourceType, :string, size: 64, null: false)
      add(:resourceId, :string, null: false)
      add(:parentId, :string)
      add(:authorName, :string)
      add(:body, :text, null: false)
      add(:editedAt, :string)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end

    create(index(:comments, [:resourceType, :resourceId, :parentId]))
    create(index(:comments, [:parentId]))

    create table(:comment_numbers, primary_key: false) do
      add(:number, :bigint, primary_key: true)
      add(:commentId, :string, null: false)
    end

    create(unique_index(:comment_numbers, [:commentId]))
  end
end

defmodule Molecule.Comments do
  @moduledoc "Polymorphic comment threads with permanent numbers and per-resource access policies."
  alias Molecule.Database, as: DB
  alias Molecule.Bond

  defmodule AccessError do
    defexception message: "Comment resource unavailable"
  end

  defp eq(k, v), do: %{"field" => k, "operator" => "=", "value" => v}
  defp target(type, id), do: [eq("resourceType", type), eq("resourceId", id)]

  def register(type, policy) when is_function(policy, 1),
    do: Bond.bond_named("comment-policy", type, policy)

  def unregister(type), do: Bond.unbond("comment-policy", type)

  def allowed?(type, id, action, uid) do
    policies = Bond.get_all("comment-policy")

    case policies[type] || policies["*"] do
      nil ->
        map_size(policies) == 0 and action != :moderate

      policy ->
        policy.(%{resourceType: type, resourceId: id, action: action, viewerId: uid}) == true
    end
  end

  defp hydrate([]), do: []

  defp hydrate(rows) do
    if loader = Bond.get("public-profiles") do
      ids = for row <- rows, row["userId"], do: row["userId"]
      profiles = if ids == [], do: %{}, else: loader.(ids)

      for row <- rows do
        if author = profiles[row["userId"]], do: Map.put(row, "author", author), else: row
      end
    else
      rows
    end
  rescue
    _ -> rows
  end

  defp hydrate_one(nil), do: nil
  defp hydrate_one(row), do: hd(hydrate([row]))

  def create(type, id, uid, input) do
    body = String.trim(input["body"])
    guest = if !uid, do: String.trim(input["authorName"] || "")
    if body == "", do: raise(ArgumentError, "Comment body is required")

    if !uid and guest == "",
      do: raise(ArgumentError, "Author name is required for guest comments")

    transaction(
      fn ->
        unless allowed?(type, id, :create, uid), do: raise(AccessError)

        if parent = input["parentId"] do
          row = DB.find_by_id("comments", parent)

          unless row && row["resourceType"] == type && row["resourceId"] == id,
            do: raise(AccessError)
        end

        now = DateTime.to_iso8601(DateTime.utc_now(:millisecond))

        row =
          DB.create("comments", %{
            "resourceType" => type,
            "resourceId" => id,
            "userId" => uid,
            "parentId" => input["parentId"],
            "authorName" => guest,
            "body" => body,
            "createdAt" => now,
            "updatedAt" => now
          }).data

        row |> Map.put("number", allocate(row["id"])) |> hydrate_one()
      end,
      5
    )
  end

  defp transaction(fun, n) do
    DB.with_transaction(fun)
  rescue
    e in [Postgrex.Error, MyXQL.Error, Exqlite.Error] ->
      if n > 1 and is_nil(DB.active_transaction()) and
           String.contains?(String.downcase(Exception.message(e)), [
             "unique",
             "duplicate",
             "deadlock",
             "locked"
           ]) do
        Process.sleep(6 - n)
        transaction(fun, n - 1)
      else
        reraise e, __STACKTRACE__
      end
  end

  def number(id), do: transaction(fn -> allocate(id) end, 5)

  defp allocate(id) do
    case DB.find_one("comment_numbers", [eq("commentId", id)]) do
      nil ->
        # Increment inside the same transaction as the insert. The row lock
        # serializes writers even with MySQL's repeatable-read isolation.
        %{rowCount: 1} =
          DB.query("UPDATE comment_sequence SET last_number=last_number+1 WHERE id=1")

        %{rows: [%{"last_number" => n}]} =
          DB.query("SELECT last_number FROM comment_sequence WHERE id=1")

        DB.create("comment_numbers", %{"commentId" => id, "number" => n})
        n

      row ->
        row["number"]
    end
  end

  def numbers([]), do: %{}

  def numbers(ids) do
    DB.find_many("comment_numbers", %{
      "where" => [%{"field" => "commentId", "operator" => "in", "value" => ids}]
    })
    |> Map.new(&{&1["commentId"], &1["number"]})
  end

  def by_number(n) when is_integer(n) and n > 0 do
    with %{"commentId" => id} <- DB.find_one("comment_numbers", [eq("number", n)]),
         row when is_map(row) <- get(id),
         do: Map.put(row, "number", n)
  end

  def by_number(_), do: nil
  def get(id), do: hydrate_one(DB.find_by_id("comments", id))

  def update(id, uid, body) do
    row = DB.find_by_id("comments", id)

    if row && uid && uid == row["userId"] do
      now = DateTime.utc_now(:millisecond)
      {:ok, last, 0} = DateTime.from_iso8601(row["updatedAt"])
      stamp = if DateTime.after?(now, last), do: now, else: DateTime.add(last, 1, :millisecond)

      hydrate_one(
        DB.update_by_id("comments", id, %{
          "body" => String.trim(body),
          "editedAt" => DateTime.to_iso8601(now),
          "updatedAt" => DateTime.to_iso8601(stamp)
        }).data
      )
    end
  end

  def delete(id, uid) do
    row = DB.find_by_id("comments", id)

    if row &&
         ((uid && uid == row["userId"]) ||
            allowed?(row["resourceType"], row["resourceId"], :moderate, uid)),
       do: DB.delete_by_id("comments", id).affected > 0,
       else: false
  end

  def count(type, id), do: DB.count("comments", target(type, id))

  def list(type, id, opts \\ %{}),
    do:
      page(target(type, id) ++ [%{"field" => "parentId", "operator" => "is_null"}], opts, "desc")

  def replies(id, opts \\ %{}), do: page([eq("parentId", id)], opts, "asc")

  defp page(where, opts, default) do
    limit = opts["limit"] || 20
    offset = opts["offset"] || 0
    direction = if opts["order"] in ["asc", "desc"], do: opts["order"], else: default

    data =
      DB.find_many("comments", %{
        "where" => where,
        "orderBy" => [%{"field" => "createdAt", "direction" => direction}],
        "limit" => limit,
        "offset" => offset
      })

    numbers = numbers(Enum.map(data, & &1["id"]))

    rows =
      for row <- data do
        if n = numbers[row["id"]], do: Map.put(row, "number", n), else: row
      end

    %{data: hydrate(rows), total: DB.count("comments", where), limit: limit, offset: offset}
  end
end

defmodule Molecule.Database.CommentSequenceMigration do
  use Ecto.Migration

  def change do
    create table(:comment_sequence, primary_key: false) do
      add(:id, :integer, primary_key: true)
      add(:last_number, :bigint, null: false)
    end

    execute(
      "INSERT INTO comment_sequence (id,last_number) SELECT 1,COALESCE(MAX(number),0) FROM comment_numbers",
      "DELETE FROM comment_sequence"
    )
  end
end
