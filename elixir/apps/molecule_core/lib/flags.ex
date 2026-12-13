defmodule Molecule.Database.FlagsAndNotifications do
  use Ecto.Migration

  def change do
    create table(:feature_flags, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:name, :string, null: false)
      add(:enabled, :integer, null: false)
      add(:description, :text)
      add(:rules, :text)
      add(:percentage, :float)
      add(:created_at, :string, null: false)
      add(:updated_at, :string, null: false)
    end

    create(unique_index(:feature_flags, [:name]))

    create table(:notifications, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:user_id, :string, null: false)
      add(:type, :string, null: false)
      add(:title, :text, null: false)
      add(:body, :text, null: false)
      add(:read, :integer, null: false)
      add(:data, :text)
      add(:channels, :text)
      add(:created_at, :string, null: false)
    end

    create(index(:notifications, [:user_id, :created_at, :id]))

    create table(:notification_preferences, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:user_id, :string, null: false)
      add(:email, :integer, null: false)
      add(:push, :integer, null: false)
      add(:sms, :integer, null: false)
      add(:channels, :text)
    end

    create(unique_index(:notification_preferences, [:user_id]))
  end
end

defmodule Molecule.FeatureFlags.Database do
  @behaviour Molecule.FeatureFlags
  alias Molecule.Database, as: DB
  defp table(opts), do: opts[:table_name] || "feature_flags"

  defp row(opts, name),
    do: DB.find_one(table(opts), [%{"field" => "name", "operator" => "=", "value" => name}])

  defp decode(nil), do: nil

  defp decode(row) do
    %{
      "name" => row["name"],
      "enabled" => row["enabled"] in [1, true],
      "createdAt" => row["created_at"],
      "updatedAt" => row["updated_at"],
      "description" => row["description"],
      "rules" => if(row["rules"], do: Jason.decode!(row["rules"])),
      "percentage" => row["percentage"]
    }
    |> Map.reject(fn {_, v} -> is_nil(v) end)
  end

  @impl true
  def get_flag(opts, name), do: decode(row(opts, name))
  @impl true
  def set_flag(opts, flag) do
    now = DateTime.to_iso8601(DateTime.utc_now(:millisecond))

    data = %{
      "updated_at" => now,
      "enabled" => if(flag["enabled"], do: 1, else: 0),
      "rules" => if(flag["rules"], do: Jason.encode!(flag["rules"])),
      "percentage" => if(flag["percentage"], do: flag["percentage"] * 1.0),
      "description" => flag["description"]
    }

    result =
      case row(opts, flag["name"]) do
        nil ->
          DB.create(
            table(opts),
            Map.merge(data, %{
              "id" => Ecto.UUID.generate(),
              "name" => flag["name"],
              "created_at" => now
            })
          )

        existing ->
          DB.update_by_id(table(opts), existing["id"], data)
      end

    decode(result.data)
  end

  @impl true
  def delete_flag(opts, name) do
    existing = row(opts, name) || raise(ArgumentError, "Feature flag not found: #{name}")
    DB.delete_by_id(table(opts), existing["id"])
    :ok
  end

  @impl true
  def get_all_flags(opts),
    do:
      DB.find_many(table(opts), %{"orderBy" => [%{"field" => "name", "direction" => "asc"}]})
      |> Enum.map(&decode/1)

  @impl true
  def evaluate_for_user(opts, id, names) do
    query =
      if names in [nil, []],
        do: %{},
        else: %{"where" => [%{"field" => "name", "operator" => "in", "value" => names}]}

    Map.new(DB.find_many(table(opts), query), fn row ->
      {row["name"], evaluate(decode(row), %{"userId" => id})}
    end)
  end

  @impl true
  def is_enabled(opts, name, context), do: evaluate(get_flag(opts, name), context)

  def evaluate(%{"enabled" => true} = flag, ctx) do
    rules = flag["rules"] || []
    attrs = ctx["attributes"] || %{}

    matched =
      is_nil(ctx) or Enum.all?(rules, &matches(&1, Map.get(attrs, &1["attribute"], :undefined)))

    matched and
      (is_nil(flag["percentage"]) or ctx["userId"] in [nil, ""] or
         bucket(ctx["userId"] <> ":" <> flag["name"]) < flag["percentage"])
  end

  def evaluate(_, _), do: false

  defp bucket(key) do
    n =
      for <<unit::16 <- :unicode.characters_to_binary(key, :utf8, :utf16)>>, reduce: 0 do
        hash -> Bitwise.band(hash * 31 + unit, 0xFFFFFFFF)
      end

    <<signed::signed-32>> = <<n::32>>
    rem(abs(signed), 100)
  end

  defp matches(rule, actual) do
    v = rule["value"]

    case rule["operator"] do
      "eq" -> actual == v
      "neq" -> actual != v
      "in" -> is_list(v) and Enum.any?(v, &(&1 == actual))
      "notIn" -> is_list(v) and not Enum.any?(v, &(&1 == actual))
      "gt" -> is_number(actual) and is_number(v) and actual > v
      "lt" -> is_number(actual) and is_number(v) and actual < v
      _ -> false
    end
  end
end
