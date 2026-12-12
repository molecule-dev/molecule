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
  alias Molecule.Bond
  alias Molecule.Database.{Guards, EctoPool}
  def set_pool(provider), do: Bond.bond("database", provider)
  def has_pool?, do: Bond.bonded?("database")

  def get_pool,
    do:
      Bond.get("database") ||
        raise(ArgumentError, "Database pool not configured. Call setPool() first.")

  def set_store(provider), do: Bond.bond("datastore", provider)
  def has_store?, do: Bond.bonded?("datastore")

  def get_store,
    do:
      Bond.get("datastore") ||
        raise(ArgumentError, "DataStore not configured. Call setStore() first.")

  def set_migrator(factory), do: Bond.bond("database-migrator", factory)
  def has_migrator?, do: Bond.bonded?("database-migrator")

  def get_migrator,
    do:
      Bond.get("database-migrator") ||
        raise(ArgumentError, "Database migrator not configured. Call setMigrator() first.")

  def run_migrations(path, options \\ nil), do: get_migrator().(path, options).()

  defp pool do
    case get_pool() do
      {repo, repo} -> {EctoPool, repo}
      provider -> provider
    end
  end

  def query(text, values \\ []), do: invoke(pool(), :query, [text, values])
  def connect, do: invoke(pool(), :connect, [])
  def close, do: invoke(pool(), :close, [])
  def stats, do: invoke(pool(), :stats, [])
  def sql_capabilities, do: invoke(pool(), :sql_capabilities, [])
  def active_transaction, do: Process.get({__MODULE__, :transaction})

  def transactional? do
    if has_pool?() do
      {mod, _} = pool()
      Code.ensure_loaded?(mod) and function_exported?(mod, :with_transaction, 2)
    else
      false
    end
  end

  def with_transaction(fun) do
    if active_transaction() do
      fun.()
    else
      {mod, opts} = pool()

      unless Code.ensure_loaded?(mod) and function_exported?(mod, :with_transaction, 2),
        do:
          raise(
            ArgumentError,
            "withTransaction(): the bonded database has no interactive transactions (Cloudflare D1). Group the writes into one batch instead."
          )

      mod.with_transaction(opts, fn tx ->
        Process.put({__MODULE__, :transaction}, tx)

        try do
          fun.()
        after
          Process.delete({__MODULE__, :transaction})
        end
      end)
    end
  end

  defp invoke({module, options}, operation, args), do: apply(module, operation, [options | args])
  def find_by_id(table, id), do: invoke(get_store(), :find_by_id, [table, id])

  def find_one(table, where) do
    Guards.where(where, "findOne")
    invoke(get_store(), :find_one, [table, where])
  end

  def find_many(table, options \\ %{}) do
    Guards.find_many(options)
    invoke(get_store(), :find_many, [table, options])
  end

  def count(table, where \\ []) do
    Guards.optional(where)
    invoke(get_store(), :count, [table, where])
  end

  def create(table, data), do: invoke(get_store(), :create, [table, data])
  def update_by_id(table, id, data), do: invoke(get_store(), :update_by_id, [table, id, data])

  def update_many(table, where, data) do
    Guards.where(where, "updateMany")
    invoke(get_store(), :update_many, [table, where, data])
  end

  def delete_by_id(table, id), do: invoke(get_store(), :delete_by_id, [table, id])

  def delete_many(table, where) do
    Guards.where(where, "deleteMany")
    invoke(get_store(), :delete_many, [table, where])
  end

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
                 {2_026_121_207, Molecule.Database.AuditMigration},
                 {2_026_121_208, Molecule.Database.FlagsAndNotifications},
                 {2_026_121_209, Molecule.Database.BookmarkMigration},
                 {2_026_121_210, Molecule.Database.FollowMigration},
                 {2_026_121_211, Molecule.Database.AddressMigration},
                 {2_026_121_212, Molecule.Database.ThreadMigration},
                 {2_026_121_213, Molecule.Database.CommentSequenceMigration},
                 {2_026_121_214, Molecule.Database.ReactionMigration},
                 {2_026_121_215, Molecule.Database.ReviewMigration},
                 {2_026_121_216, Molecule.Database.TagMigration},
                 {2_026_121_217, Molecule.Database.ModerationMigration},
                 {2_026_121_218, Molecule.Database.PreferencesMigration},
                 {2_026_121_219, Molecule.Database.DeviceMigration},
                 {2_026_121_220, Molecule.Database.StreakMigration},
                 {2_026_121_221, Molecule.Database.LeaderboardMigration},
                 {2_026_121_222, Molecule.Database.UserProfileMigration}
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
