defmodule Molecule.Database.OAuthMigration do
  use Ecto.Migration

  def up do
    # OAuth-only identities may have neither mailbox nor password. Preserve all references and indexes.
    if repo().__adapter__() == Ecto.Adapters.SQLite3 do
      drop(unique_index(:molecule_users, [:email]))

      for col <- ~w(email password_hash) do
        execute("ALTER TABLE molecule_users RENAME COLUMN #{col} TO previous_#{col}")
        execute("ALTER TABLE molecule_users ADD COLUMN #{col} TEXT")
        execute("UPDATE molecule_users SET #{col}=previous_#{col}")
        execute("ALTER TABLE molecule_users DROP COLUMN previous_#{col}")
      end

      create(unique_index(:molecule_users, [:email]))
    else
      alter table(:molecule_users) do
        modify(:email, :string, null: true)
        modify(:password_hash, :string, null: true)
      end
    end

    alter table(:molecule_users) do
      add(:oauth_server, :string)
      add(:oauth_id, :string)
      add(:oauth_data, :map)
      add(:username, :string)
      add(:bio, :text)
      add(:email_verified, :boolean, default: false, null: false)
    end

    create(unique_index(:molecule_users, [:oauth_server, :oauth_id]))
    create(unique_index(:molecule_users, [:username]))
  end
end

defmodule Molecule.Accounts.OAuth do
  @moduledoc "Link provider identities and issue device sessions in one database transaction."
  alias Molecule.Accounts.{User, Device}
  import Molecule.Database, only: [repo: 0]
  import Ecto.Query
  @collision {409, "oauthEmailCollision"}
  def login(p, device_name \\ nil) do
    email = if is_binary(p[:email]), do: nonempty(String.downcase(String.trim(p.email)))
    verified = p[:emailVerified] === true
    profile = %{oauth_server: p.oauthServer, oauth_id: p.oauthId, oauth_data: p[:oauthData]}

    fields = %{
      name: nonempty(p[:name]) || (email && hd(String.split(email, "@"))),
      bio: p[:bio] && String.slice(p.bio, 0, 1000)
    }

    repo().transaction(fn ->
      user =
        repo().get_by(Molecule.Accounts.locked_users(),
          oauth_server: p.oauthServer,
          oauth_id: p.oauthId
        )

      existing = email && repo().get_by(User, email: email)

      claimed = is_nil(user) and not is_nil(existing) and verified and !existing.email_verified

      user =
        cond do
          user && (user.oauth_id != p.oauthId or user.oauth_server != p.oauthServer) ->
            repo().rollback({403, "oauthVerificationFailed"})

          user && user.active_factor ->
            repo().rollback({403, "twoFactorRequiresPassword"})

          user ->
            changes =
              cond do
                verified and email != nil and is_nil(user.email) and is_nil(existing) ->
                  %{email: email, email_verified: true}

                verified and email != nil and email == user.email ->
                  %{email_verified: true}

                true ->
                  %{}
              end

            user
            |> Ecto.Changeset.change(
              Map.merge(changes, %{
                name: user.name || fields.name,
                bio: user.bio || fields.bio,
                oauth_data: p[:oauthData]
              })
            )
            |> repo().update!()

          existing && verified && !existing.email_verified ->
            # Compare-and-set prevents two concurrent grants from claiming the same mailbox.
            query =
              from(u in User,
                where: u.id == ^existing.id and u.email == ^email and u.email_verified == false
              )

            changes =
              Map.merge(profile, %{
                email_verified: true,
                password_hash: nil,
                pending_factor: nil,
                active_factor: nil,
                last_factor_step: nil,
                reset_digest: nil,
                reset_at: nil,
                updated_at: DateTime.utc_now(),
                name: existing.name || fields.name,
                bio: existing.bio || fields.bio
              })

            unless match?({1, _}, repo().update_all(query, set: Map.to_list(changes))),
              do: repo().rollback(@collision)

            repo().delete_all(from(d in Device, where: d.user_id == ^existing.id))
            repo().get!(User, existing.id)

          existing ->
            repo().rollback(@collision)

          true ->
            id = Ecto.UUID.generate()
            username = unique_name(p, id)

            attrs =
              profile
              |> Map.merge(fields)
              |> Map.merge(%{email: email, email_verified: verified, username: username, id: id})

            changeset =
              struct!(User, attrs)
              |> Ecto.Changeset.change()
              |> Ecto.Changeset.unique_constraint(:email)
              |> Ecto.Changeset.unique_constraint(:username)
              |> Ecto.Changeset.unique_constraint([:oauth_server, :oauth_id])

            case repo().insert(changeset, mode: :savepoint) do
              {:ok, row} ->
                row

              {:error, _} ->
                repo().rollback(
                  if email && repo().get_by(User, email: email),
                    do: @collision,
                    else: {500, "failedToCreateUser"}
                )
            end
        end

      {Molecule.Accounts.open(user, device_name), claimed}
    end)
    |> case do
      {:ok, {session, true}} -> Molecule.Devices.notify_after_commit({:ok, session})
      {:ok, {session, false}} -> {:ok, session}
      error -> error
    end
  end

  defp nonempty(v) when is_binary(v) and v != "", do: v
  defp nonempty(_), do: nil

  defp sanitize(v),
    do:
      v
      |> String.replace(~r/[^a-zA-Z0-9_.-]/, "")
      |> String.replace(~r/^[^a-zA-Z0-9]+/, "")
      |> String.slice(0, 255)
      |> nonempty()

  defp unique_name(p, id) do
    prefix = String.slice(id, 0, 8)

    base =
      sanitize(hd(String.split(p[:username] || "", "@"))) || sanitize(p.oauthId) ||
        "user" <> prefix

    Enum.find_value(0..20, fn index ->
      suffix =
        cond do
          index == 0 -> ""
          index <= 10 -> to_string(index + 1)
          true -> prefix <> to_string(index)
        end

      name = String.slice(base, 0, 255 - byte_size(suffix)) <> suffix
      unless repo().get_by(User, username: name), do: name
    end) || "user" <> prefix <> String.slice(Ecto.UUID.generate(), 0, 8)
  end
end
