defmodule Molecule.Database.SQLite do
  use Ecto.Repo, otp_app: :molecule_core, adapter: Ecto.Adapters.SQLite3
  # Reserve the write lock before reading a session or claiming a provider identity.
  @impl true
  def init(_, opts), do: {:ok, Keyword.put_new(opts, :default_transaction_mode, :immediate)}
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
             Ecto.Migrator.run(
               r,
               [
                 {2_026_121_201, Molecule.Database.AccountsMigration},
                 {2_026_121_202, Molecule.Database.FactorMigration},
                 {2_026_121_203, Molecule.Database.RecoveryMigration},
                 {2_026_121_204, Molecule.Database.OAuthMigration},
                 {2_026_121_205, Molecule.Database.RoomMigration},
                 {2_026_121_206, Molecule.Database.PlanMigration},
                 {2_026_121_207, Molecule.Database.AuditMigration}
               ],
               d,
               o
             )
           end}
        ]
    end
  end
end

defmodule Molecule.Database.MySQL do
  use Ecto.Repo, otp_app: :molecule_core, adapter: Ecto.Adapters.MyXQL
end

defmodule Molecule.Vector.Pgvector do
  @moduledoc "Store vectors by namespace and rank by cosine distance in PostgreSQL."
  def init(repo) do
    repo.query!(
      "CREATE TABLE IF NOT EXISTS molecule_embeddings (namespace text NOT NULL, id text NOT NULL, embedding vector NOT NULL, PRIMARY KEY (namespace,id))"
    )
  end

  def upsert(repo, namespace, key, vector) do
    repo.query!(
      "INSERT INTO molecule_embeddings (namespace,id,embedding) VALUES ($1,$2,$3::text::vector) ON CONFLICT(namespace,id) DO UPDATE SET embedding=EXCLUDED.embedding",
      [namespace, key, Jason.encode!(vector)]
    )

    :ok
  end

  def nearest(repo, namespace, vector, n) do
    result =
      repo.query!(
        "SELECT id,embedding <=> $2::text::vector AS distance FROM molecule_embeddings WHERE namespace=$1 ORDER BY distance,id LIMIT $3",
        [namespace, Jason.encode!(vector), n]
      )

    Enum.map(result.rows, fn [id, distance] -> {id, distance} end)
  end

  def delete(repo, namespace),
    do: repo.query!("DELETE FROM molecule_embeddings WHERE namespace=$1", [namespace])
end
