defmodule Molecule.Database.PreferencesMigration do
  use Ecto.Migration

  def change do
    create table(:notifications_preferences, primary_key: false) do
      add(:userId, :string, primary_key: true)
      add(:preferences, :text, null: false)
      add(:createdAt, :string, null: false)
      add(:updatedAt, :string, null: false)
    end
  end
end

defmodule Molecule.NotificationPreferences do
  @moduledoc "Per-user, per-type notification channel preferences. Unspecified channels default to enabled."
  alias Molecule.Database, as: DB
  @table "notifications_preferences"
  @defaults Map.new(~w(email push sms inApp), &{&1, true})
  defp where(uid), do: [%{"field" => "userId", "operator" => "=", "value" => uid}]

  def get_preferences(uid) do
    case DB.find_one(@table, where(uid)) do
      nil -> %{}
      row -> Jason.decode!(row["preferences"])
    end
  end

  def enabled?(uid, type, channel), do: Map.get(get_preferences(uid)[type] || %{}, channel, true)

  def valid?(patch) when is_map(patch) do
    Enum.all?(patch, fn {name, settings} ->
      is_binary(name) and name != "" and is_map(settings) and
        Enum.all?(settings, fn {channel, value} ->
          Map.has_key?(@defaults, channel) and is_boolean(value)
        end)
    end)
  end

  def valid?(_), do: false

  def update_preferences(uid, patch) do
    DB.with_transaction(fn ->
      now = DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()
      # Ensure and lock the user's row before merging independent channel updates.
      DB.repo().insert_all(
        @table,
        [%{userId: uid, preferences: "{}", createdAt: now, updatedAt: now}],
        on_conflict: :nothing
      )

      DB.update_many(@table, where(uid), %{"updatedAt" => now})

      merged =
        Enum.reduce(patch, get_preferences(uid), fn {name, data}, prefs ->
          Map.put(prefs, name, Map.merge(prefs[name] || @defaults, data))
        end)

      DB.update_many(@table, where(uid), %{"preferences" => Jason.encode!(merged)})
      merged
    end)
  end
end
