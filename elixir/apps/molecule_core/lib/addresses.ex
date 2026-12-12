defmodule Molecule.Database.AddressMigration do
  use Ecto.Migration

  def change do
    create table(:addresses, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:userId, :string, null: false)
      add(:label, :string)
      add(:recipientName, :string, null: false)
      add(:line1, :string, null: false)
      add(:line2, :string)
      add(:region, :string)
      add(:city, :string, null: false)
      add(:postalCode, :string, null: false)
      add(:countryIso, :string, null: false)
      add(:phone, :string)
      add(:isDefaultShipping, :integer, null: false, default: 0)
      add(:isDefaultBilling, :integer, null: false, default: 0)
      add(:shippingOwner, :string)
      add(:billingOwner, :string)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end

    create(index(:addresses, [:userId]))
    create(unique_index(:addresses, [:shippingOwner]))
    create(unique_index(:addresses, [:billingOwner]))
  end
end

defmodule Molecule.Addresses do
  @moduledoc "Owner-scoped addresses with transactional billing and shipping defaults."
  alias Molecule.Database, as: DB
  @table "addresses"
  @defaults %{"shipping" => "isDefaultShipping", "billing" => "isDefaultBilling"}
  @fields ~w(label recipientName line1 line2 region city postalCode countryIso phone isDefaultShipping isDefaultBilling)
  defp eq(k, v), do: %{"field" => k, "operator" => "=", "value" => v}
  defp owner(uid), do: eq("userId", uid)
  defp decode(nil), do: nil

  defp decode(row) do
    row = Map.drop(row, ~w(shippingOwner billingOwner))

    Enum.reduce(@defaults, row, fn {_, field}, acc ->
      Map.put(acc, field, row[field] in [true, 1])
    end)
  end

  defp normalize(uid, input, except) do
    permitted = Map.take(input, @fields)

    data =
      if permitted["countryIso"],
        do: Map.update!(permitted, "countryIso", &String.upcase/1),
        else: permitted

    Enum.reduce(@defaults, data, fn {kind, field}, acc ->
      unique = kind <> "Owner"

      case Map.fetch(input, field) do
        :error ->
          acc

        {:ok, false} ->
          Map.merge(acc, %{field => 0, unique => nil})

        {:ok, true} ->
          where =
            [owner(uid), eq(field, 1)] ++
              if(except,
                do: [%{"field" => "id", "operator" => "!=", "value" => except}],
                else: []
              )

          DB.update_many(@table, where, %{field => 0, unique => nil})
          Map.merge(acc, %{field => 1, unique => uid})
      end
    end)
  end

  def create(uid, input) do
    DB.with_transaction(fn ->
      now = DateTime.to_iso8601(DateTime.utc_now(:millisecond))

      props =
        Map.merge(normalize(uid, input, nil), %{
          "userId" => uid,
          "createdAt" => now,
          "updatedAt" => now
        })

      decode(DB.create(@table, props).data)
    end)
  end

  def get(uid, id), do: decode(DB.find_one(@table, [owner(uid), eq("id", id)]))

  def update(uid, id, patch) do
    DB.with_transaction(fn ->
      if get(uid, id) do
        data = normalize(uid, patch, id)
        decode(DB.update_by_id(@table, id, data).data)
      end
    end)
  end

  def set_default(uid, id, kind),
    do: update(uid, id, %{Map.fetch!(@defaults, kind) => true}) != nil

  def default(uid, kind),
    do: decode(DB.find_one(@table, [owner(uid), eq(Map.fetch!(@defaults, kind), 1)]))

  def delete(uid, id), do: DB.delete_many(@table, [owner(uid), eq("id", id)]).affected > 0
  def count(uid), do: DB.count(@table, [owner(uid)])

  def list(uid) do
    order =
      for field <- ~w(isDefaultShipping isDefaultBilling createdAt),
          do: %{"field" => field, "direction" => "desc"}

    DB.find_many(@table, %{"where" => [owner(uid)], "orderBy" => order}) |> Enum.map(&decode/1)
  end
end
