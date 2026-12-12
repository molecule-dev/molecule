defmodule Molecule.Database.SQLite do
  use Ecto.Repo, otp_app: :molecule_core, adapter: Ecto.Adapters.SQLite3
end

defmodule Molecule.Database.PostgreSQL do
  use Ecto.Repo, otp_app: :molecule_core, adapter: Ecto.Adapters.Postgres
end

defmodule Molecule.Database.AccountsMigration do
  use Ecto.Migration

  def change do
    create table(:molecule_users, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:email, :string, null: false)
      add(:name, :string)
      add(:password_hash, :string, null: false)
      timestamps(type: :utc_datetime_usec)
    end

    create(unique_index(:molecule_users, [:email]))

    create table(:molecule_devices, primary_key: false) do
      add(:id, :string, primary_key: true)

      add(:user_id, references(:molecule_users, type: :string, on_delete: :delete_all),
        null: false
      )
    end

    create(index(:molecule_devices, [:user_id]))

    create table(:molecule_comments, primary_key: false) do
      add(:id, :string, primary_key: true)

      add(:user_id, references(:molecule_users, type: :string, on_delete: :delete_all),
        null: false
      )

      add(:target, :string, null: false)
      add(:body, :text, null: false)
      timestamps(type: :utc_datetime_usec)
    end

    create(index(:molecule_comments, [:target]))
  end
end

defmodule Molecule.Database do
  @moduledoc "Starts the selected repository and migrates it before serving requests."
  def repo, do: elem(Molecule.Bond.fetch!("database"), 0)

  def children do
    case Application.get_env(:molecule_core, :database) do
      nil ->
        []

      {repo, opts} ->
        [
          {repo, opts},
          {Ecto.Migrator,
           repos: [repo],
           migrator: fn r, d, o ->
             Ecto.Migrator.run(r, [{2_026_121_201, Molecule.Database.AccountsMigration}], d, o)
           end}
        ]
    end
  end
end
