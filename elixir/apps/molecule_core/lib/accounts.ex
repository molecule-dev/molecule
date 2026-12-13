defmodule Molecule.Database.UserProfileMigration do
  use Ecto.Migration

  def change do
    alter table(:molecule_users) do
      add(:avatar, :text)
      add(:plan_auto_renews, :boolean, default: false, null: false)
      add(:locale, :string)
    end
  end
end

defmodule Molecule.Accounts.User do
  use Ecto.Schema
  @primary_key {:id, :string, autogenerate: false}
  schema "molecule_users" do
    field(:email, :string)
    field(:is_anonymous, :boolean, default: false)
    field(:plan_key, :string)
    field(:plan_expires_at, :string)
    field(:plan_auto_renews, :boolean, default: false)
    field(:email_verified, :boolean, default: false)
    field(:oauth_id, :string, redact: true)
    field(:oauth_server, :string)
    field(:oauth_data, :map, redact: true)
    field(:username, :string)
    field(:bio, :string)
    field(:avatar, :string)
    field(:locale, :string)
    field(:name, :string)
    field(:pending_factor, :string, redact: true)
    field(:active_factor, :string, redact: true)
    field(:last_factor_step, :integer, redact: true)
    field(:reset_digest, :string, redact: true)
    field(:reset_at, :utc_datetime_usec, redact: true)
    field(:password_hash, :string, redact: true)
    timestamps(type: :utc_datetime_usec)
  end
end

defmodule Molecule.Accounts.Device do
  use Ecto.Schema
  @primary_key {:id, :string, autogenerate: false}
  schema "molecule_devices" do
    field(:name, :string)
    field(:created_at, :string)
    field(:updated_at, :string)
    field(:push_platform, :string)
    field(:push_subscription, :map)
    field(:has_push_subscription, :boolean)
    field(:user_id, :string)
  end
end

defmodule Molecule.Accounts do
  @moduledoc "Database-backed accounts and revocable device sessions."
  import Ecto.Query
  import Molecule.Database, only: [repo: 0]
  alias Molecule.Accounts.{User, Device}
  alias Molecule.{Password, Session}

  @username_re ~r/\A[A-Za-z0-9][A-Za-z0-9_.-]*\z/
  @email_re ~r/\A[^\s@]+@[^\s@]+\.[^\s@]+\z/
  @max_avatar_length 262_144

  def public(user) do
    base = %{
      id: user.id,
      email: user.email,
      name: user.name,
      createdAt: user.inserted_at,
      updatedAt: user.updated_at
    }

    base =
      if user.oauth_server do
        Map.merge(base, %{
          oauthServer: user.oauth_server,
          username: user.username,
          emailVerified: user.email_verified,
          bio: user.bio
        })
      else
        base
        |> maybe_put(:username, user.username)
        |> maybe_put(:bio, user.bio)
      end

    base
    |> maybe_put(:avatar, user.avatar)
    |> maybe_put(:planKey, user.plan_key)
    |> maybe_put(:planExpiresAt, user.plan_expires_at)
    |> then(fn m ->
      if user.plan_key != nil,
        do: Map.put(m, :planAutoRenews, user.plan_auto_renews == true),
        else: m
    end)
  end

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, key, val), do: Map.put(map, key, val)

  defp acceptable(password, key) do
    with :ok <- validate(password, key), do: Password.check_size(password)
  end

  def register(attrs) when is_map(attrs) do
    if is_map(attrs["user"]) and is_binary(attrs["user"]["password"]) and
         not Map.has_key?(attrs, "password") do
      {:error, {400, "bodyNestedUnderUser"}}
    else
      with :ok <- acceptable(attrs["password"], "passwordRequired"),
           {:ok, email} <- validate_register_email(attrs["email"], attrs["username"]),
           {:ok, username} <- validate_optional_username(attrs["username"]) do
        name = if is_binary(attrs["name"]), do: String.slice(attrs["name"], 0, 255)
        bio = if is_binary(attrs["bio"]), do: String.slice(attrs["bio"], 0, 1000)

        avatar =
          if is_binary(attrs["avatar"]) and byte_size(attrs["avatar"]) <= @max_avatar_length,
            do: attrs["avatar"]

        changeset =
          %User{
            id: Ecto.UUID.generate(),
            email: email,
            username: username,
            name: name,
            bio: bio,
            avatar: avatar,
            password_hash: Password.hash(attrs["password"])
          }
          |> Ecto.Changeset.change()
          |> Ecto.Changeset.unique_constraint(:email)
          |> Ecto.Changeset.unique_constraint(:username)

        case repo().transaction(fn ->
               case repo().insert(changeset) do
                 {:ok, user} ->
                   open(user, attrs["deviceName"])

                 {:error, cs} ->
                   if Keyword.has_key?(cs.errors, :username) do
                     repo().rollback({403, "usernameUnavailable"})
                   else
                     repo().rollback({403, "emailAlreadyRegistered"})
                   end
               end
             end) do
          {:ok, {pub, _token}} = ok ->
            track_event("user.signup", pub.id, %{method: "password"})
            ok

          other ->
            other
        end
      end
    end
  end

  def register(_), do: {:error, {400, "passwordRequired"}}

  defp validate_register_email(nil, username) when is_binary(username) and username != "",
    do: {:ok, nil}

  defp validate_register_email("", username) when is_binary(username) and username != "",
    do: {:ok, nil}

  defp validate_register_email(email, _username) when is_binary(email) do
    trimmed = email |> String.trim() |> String.downcase()

    if String.length(trimmed) <= 1023 and Regex.match?(@email_re, trimmed),
      do: {:ok, trimmed},
      else: {:error, {400, "emailInvalid"}}
  end

  defp validate_register_email(_, _), do: {:error, {400, "emailInvalid"}}

  defp validate_optional_username(nil), do: {:ok, nil}
  defp validate_optional_username(""), do: {:ok, nil}

  defp validate_optional_username(u) when is_binary(u) do
    trimmed = String.trim(u)

    if trimmed != "" and String.length(trimmed) <= 255 and Regex.match?(@username_re, trimmed),
      do: {:ok, trimmed},
      else: {:error, {400, "usernameInvalid"}}
  end

  defp validate_optional_username(_), do: {:error, {400, "usernameInvalid"}}

  @credentials ~w(username email password passwordResetToken)
  def login(attrs) when is_map(attrs) do
    envelope =
      unless Enum.any?(@credentials, &Map.has_key?(attrs, &1)) do
        Enum.find_value(attrs, fn {name, body} ->
          if is_map(body) and (is_binary(body["username"]) or is_binary(body["email"])) and
               (is_binary(body["password"]) or is_binary(body["passwordResetToken"])),
             do: name
        end)
      end

    if envelope,
      do: {:error, {400, "credentialsNested", %{"envelope" => Jason.encode!(envelope)}}},
      else: authenticate_credentials(attrs)
  end

  def login(_), do: login(%{})

  defp lookup_login_user(attrs) do
    raw_email = attrs["email"]
    raw_username = attrs["username"]

    cond do
      is_binary(raw_email) and String.trim(raw_email) != "" ->
        norm = raw_email |> String.trim() |> String.downcase()
        repo().get_by(User, email: norm)

      is_binary(raw_username) and String.trim(raw_username) != "" ->
        trimmed = String.trim(raw_username)

        repo().get_by(User, username: trimmed) ||
          repo().get_by(User, email: String.downcase(trimmed))

      true ->
        nil
    end
  end

  defp authenticate_credentials(attrs) do
    reset_token = attrs["passwordResetToken"]

    if is_binary(reset_token) and reset_token != "" do
      authenticate_with_reset_token(attrs, reset_token)
    else
      user = lookup_login_user(attrs)

      cond do
        is_nil(user) or is_nil(user.password_hash) ->
          if is_binary(attrs["password"]) and attrs["password"] != "",
            do: Password.hash("invalid-login")

          {:error, {403, "invalidCredentials"}}

        Password.compare(attrs["password"], user.password_hash) ->
          with :ok <- Molecule.Accounts.Factors.authenticate(user, attrs["twoFactorToken"]),
               {:ok, {pub, _}} = ok <- password_session(user, attrs["deviceName"]) do
            track_event("user.login", pub.id, %{method: "password"})
            ok
          end

        true ->
          {:error, {403, "invalidCredentials"}}
      end
    end
  end

  defp authenticate_with_reset_token(attrs, token) do
    digest = :crypto.hash(:sha256, token) |> Base.encode16(case: :lower)
    user = lookup_login_user(attrs) || repo().get_by(User, reset_digest: digest)

    valid_token? =
      match?(%User{reset_digest: d, reset_at: %DateTime{}} when is_binary(d), user) and
        DateTime.diff(DateTime.utc_now(), user.reset_at, :millisecond) in 0..3_600_000 and
        byte_size(user.reset_digest) == byte_size(digest) and
        :crypto.hash_equals(user.reset_digest, digest)

    if valid_token? do
      # Check 2FA BEFORE consuming the single-use reset token so a 206 challenge doesn't burn it
      with :ok <- Molecule.Accounts.Factors.authenticate(user, attrs["twoFactorToken"]) do
        repo().transaction(fn ->
          query = from(u in User, where: u.id == ^user.id and u.reset_digest == ^digest)

          case repo().update_all(query, set: [reset_digest: nil, reset_at: nil]) do
            {1, _} ->
              current = repo().get!(User, user.id)
              open(current, attrs["deviceName"])

            _ ->
              repo().rollback({403, "invalidCredentials"})
          end
        end)
      end
    else
      {:error, {403, "invalidCredentials"}}
    end
  end

  # Credential checks can race an OAuth claim or password reset. Recheck under
  # the user row lock so revocation cannot leave a newly issued stale session.
  defp password_session(user, name) do
    repo().transaction(fn ->
      current = repo().get(locked_users(), user.id)

      if current && current.password_hash == user.password_hash &&
           current.active_factor == user.active_factor,
         do: open(current, name),
         else: repo().rollback({403, "invalidCredentials"})
    end)
  end

  @doc false
  def locked_users do
    if repo().__adapter__() == Ecto.Adapters.SQLite3,
      do: User,
      else: from(u in User, lock: "FOR UPDATE")
  end

  @doc false
  def open(user, name \\ nil) do
    # Anonymous browsers must not share revocation state simply because both omitted a name.
    id =
      if is_binary(name) and name != "",
        do: Molecule.Devices.create_or_update(user.id, name),
        else: Molecule.Devices.register(user.id, "Unknown")

    unless id, do: repo().rollback({400, "badRequest"})
    {public(user), Session.issue(user.id, id)}
  end

  def authenticate(token) do
    with {:ok, user, device, claims} <- authenticate_claims(token),
         do: {:ok, user, device, claims["iat"]}
  end

  def authenticate_claims(token) do
    with {:ok, %{"userId" => uid, "deviceId" => did} = claims} <-
           Session.verify_claims(token, Molecule.JWT.provider!()),
         %Device{} = device <- repo().get_by(Device, id: did, user_id: uid),
         %User{} = user <- repo().get(User, uid) do
      {:ok, user, device, claims}
    else
      _ -> :error
    end
  end

  # The same foreign key transaction removes credentials and every device.
  def delete(%User{id: id}) do
    case repo().delete_all(from(u in User, where: u.id == ^id)) do
      {0, _} ->
        {:error, {404, "notFound"}}

      {1, _} ->
        Molecule.Devices.revoked(nil)
        track_deletion(id)
        {:ok, %{id: id}}
    end
  end

  defp track_deletion(id) do
    Molecule.Bond.get_analytics().track.(%{name: "user.deleted", userId: id})
  rescue
    _ -> :ok
  end

  defp track_event(name, user_id, props) do
    Molecule.Bond.get_analytics().track.(Map.merge(%{name: name, userId: user_id}, props))
  rescue
    _ -> :ok
  end

  def logout(device) do
    result = repo().delete_all(from(d in Device, where: d.id == ^device.id))
    Molecule.Devices.revoked(device.id)
    result
  end

  @updatable_keys ~w(name username email avatar bio oauthData)
  def has_updatable_fields?(attrs) when is_map(attrs),
    do: Enum.any?(@updatable_keys, &Map.has_key?(attrs, &1))

  def has_updatable_fields?(_), do: false

  def update(user, attrs) when is_map(attrs) do
    with {:ok, changes} <- build_update_changes(user, attrs) do
      if map_size(changes) == 0 do
        {:error, {400, "noUpdatableFields"}}
      else
        changeset =
          user
          |> Ecto.Changeset.change(changes)
          |> Ecto.Changeset.unique_constraint(:email)
          |> Ecto.Changeset.unique_constraint(:username)

        case repo().update(changeset) do
          {:ok, updated} ->
            track_event("user.profile_updated", updated.id, %{})
            {:ok, public(updated)}

          {:error, cs} ->
            if Keyword.has_key?(cs.errors, :username) do
              {:error, {403, "usernameUnavailable"}}
            else
              {:error, {403, "emailAlreadyRegistered"}}
            end
        end
      end
    end
  end

  defp build_update_changes(user, attrs) do
    with {:ok, c} <- put_update_name(%{}, attrs),
         {:ok, c} <- put_update_username(c, attrs),
         {:ok, c} <- put_update_email(c, user, attrs),
         {:ok, c} <- put_update_avatar(c, attrs),
         {:ok, c} <- put_update_bio(c, attrs),
         {:ok, c} <- put_update_oauth_data(c, attrs) do
      {:ok, c}
    end
  end

  defp put_update_name(c, %{"name" => name}) when is_binary(name),
    do: {:ok, Map.put(c, :name, String.slice(name, 0, 255))}

  defp put_update_name(c, %{"name" => nil}), do: {:ok, Map.put(c, :name, nil)}
  defp put_update_name(c, _), do: {:ok, c}

  defp put_update_username(c, %{"username" => u}) when is_binary(u) do
    trimmed = String.trim(u)

    if trimmed != "" and String.length(trimmed) <= 255 and Regex.match?(@username_re, trimmed),
      do: {:ok, Map.put(c, :username, trimmed)},
      else: {:error, {400, "usernameInvalid"}}
  end

  defp put_update_username(_c, %{"username" => _}), do: {:error, {400, "usernameInvalid"}}
  defp put_update_username(c, _), do: {:ok, c}

  defp put_update_email(c, user, %{"email" => email} = attrs) when is_binary(email) do
    norm = email |> String.trim() |> String.downcase()

    cond do
      String.length(norm) > 1023 or not Regex.match?(@email_re, norm) ->
        {:error, {400, "emailInvalid"}}

      norm == user.email ->
        {:ok, c}

      not is_nil(user.password_hash) and attrs["currentPassword"] in [nil, ""] ->
        {:error, {400, "currentPasswordRequired"}}

      not is_nil(user.password_hash) and
          not Password.compare(attrs["currentPassword"], user.password_hash) ->
        {:error, {403, "currentPasswordIncorrect"}}

      true ->
        {:ok, c |> Map.put(:email, norm) |> Map.put(:email_verified, false)}
    end
  end

  defp put_update_email(_c, _user, %{"email" => _}), do: {:error, {400, "emailInvalid"}}
  defp put_update_email(c, _user, _), do: {:ok, c}

  defp put_update_avatar(c, %{"avatar" => nil}), do: {:ok, Map.put(c, :avatar, nil)}

  defp put_update_avatar(c, %{"avatar" => a}) when is_binary(a) do
    if byte_size(a) > @max_avatar_length,
      do: {:error, {400, "avatarTooLarge"}},
      else: {:ok, Map.put(c, :avatar, a)}
  end

  defp put_update_avatar(_c, %{"avatar" => _}), do: {:error, {400, "avatarInvalid"}}
  defp put_update_avatar(c, _), do: {:ok, c}

  defp put_update_bio(c, %{"bio" => nil}), do: {:ok, Map.put(c, :bio, nil)}

  defp put_update_bio(c, %{"bio" => b}) when is_binary(b) do
    if String.length(b) > 1000,
      do: {:error, {400, "bioTooLong"}},
      else: {:ok, Map.put(c, :bio, b)}
  end

  defp put_update_bio(_c, %{"bio" => _}), do: {:error, {400, "bioInvalid"}}
  defp put_update_bio(c, _), do: {:ok, c}

  defp put_update_oauth_data(c, %{"oauthData" => d}) when is_map(d),
    do: {:ok, Map.put(c, :oauth_data, d)}

  defp put_update_oauth_data(_c, %{"oauthData" => _}), do: {:error, {400, "oauthDataInvalid"}}
  defp put_update_oauth_data(c, _), do: {:ok, c}

  def change_password(user, device, attrs) do
    with :ok <- acceptable(attrs["newPassword"], "newPasswordRequired") do
      oauth_only? = is_nil(user.password_hash)

      cond do
        not oauth_only? and attrs["currentPassword"] in [nil, ""] ->
          {:error, {400, "currentPasswordRequired"}}

        not oauth_only? and not Password.compare(attrs["currentPassword"], user.password_hash) ->
          {:error, {403, "currentPasswordIncorrect"}}

        true ->
          hash = Password.hash(attrs["newPassword"])

          result =
            repo().transaction(fn ->
              query =
                if oauth_only? do
                  from(u in User, where: u.id == ^user.id and is_nil(u.password_hash))
                else
                  from(u in User,
                    where: u.id == ^user.id and u.password_hash == ^user.password_hash
                  )
                end

              case repo().update_all(query,
                     set: [
                       password_hash: hash,
                       reset_digest: nil,
                       reset_at: nil,
                       updated_at: DateTime.utc_now()
                     ]
                   ) do
                {1, _} ->
                  repo().delete_all(
                    from(d in Device, where: d.user_id == ^user.id and d.id != ^device.id)
                  )

                _ ->
                  repo().rollback({403, "currentPasswordIncorrect"})
              end
            end)
            |> Molecule.Devices.notify_after_commit()

          if match?({:ok, _}, result), do: track_event("user.password_changed", user.id, %{})
          result
      end
    end
  end

  @doc "Trusted server-only idempotent user provisioning without issuing a session."
  def provision_user(%{props: props} = input) when is_map(props) do
    email =
      case props["email"] || props[:email] do
        e when is_binary(e) -> e |> String.trim() |> String.downcase()
        _ -> nil
      end

    username = props["username"] || props[:username]
    name = props["name"] || props[:name]
    password = input[:password] || input["password"]

    existing =
      cond do
        is_binary(email) and email != "" -> repo().get_by(User, email: email)
        is_binary(username) and username != "" -> repo().get_by(User, username: username)
        true -> nil
      end

    if existing do
      {:ok, %{user: public(existing), created: false}}
    else
      hash = if is_binary(password) and password != "", do: Password.hash(password)

      changeset =
        %User{
          id: props["id"] || props[:id] || Ecto.UUID.generate(),
          email: email,
          username: username,
          name: name,
          password_hash: hash
        }
        |> Ecto.Changeset.change()
        |> Ecto.Changeset.unique_constraint(:email)
        |> Ecto.Changeset.unique_constraint(:username)

      case repo().insert(changeset) do
        {:ok, user} ->
          {:ok, %{user: public(user), created: true}}

        {:error, _} ->
          winner =
            (email && repo().get_by(User, email: email)) ||
              (username && repo().get_by(User, username: username))

          if winner,
            do: {:ok, %{user: public(winner), created: false}},
            else: {:error, {500, "failedToCreateUser"}}
      end
    end
  end

  @doc "Batch lookup of public user profiles by ID list."
  def get_public_profiles(ids) when is_list(ids) do
    unique = ids |> Enum.filter(&is_binary/1) |> Enum.uniq()

    if unique == [] do
      %{}
    else
      from(u in User, where: u.id in ^unique)
      |> repo().all()
      |> Map.new(fn u -> {u.id, public(u)} end)
    end
  end

  def validate(password, key) when not is_binary(password) or password == "",
    do: {:error, {400, key}}

  def validate(password, _) do
    units = div(byte_size(:unicode.characters_to_binary(password, :utf8, :utf16)), 2)

    cond do
      units > 1024 -> {:error, {400, "passwordTooLong", %{"max" => "1024"}}}
      units < 8 -> {:error, {400, "passwordTooShort"}}
      true -> :ok
    end
  end
end
