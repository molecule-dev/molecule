defmodule Molecule.Accounts.User do
  use Ecto.Schema
  @primary_key {:id, :string, autogenerate: false}
  schema "molecule_users" do
    field(:email, :string)
    field(:is_anonymous, :boolean, default: false)
    field(:plan_key, :string)
    field(:plan_expires_at, :string)
    field(:email_verified, :boolean, default: false)
    field(:oauth_id, :string, redact: true)
    field(:oauth_server, :string)
    field(:oauth_data, :map, redact: true)
    field(:username, :string)
    field(:bio, :string)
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

  def public(user) do
    base = %{
      id: user.id,
      email: user.email,
      name: user.name,
      createdAt: user.inserted_at,
      updatedAt: user.updated_at
    }

    if user.oauth_server do
      Map.merge(base, %{
        oauthServer: user.oauth_server,
        username: user.username,
        emailVerified: user.email_verified,
        bio: user.bio
      })
    else
      base
    end
  end

  defp acceptable(password, key) do
    with :ok <- validate(password, key), do: Password.check_size(password)
  end

  def register(attrs) do
    with :ok <- acceptable(attrs["password"], "passwordRequired"),
         email when is_binary(email) <- attrs["email"],
         email = email |> String.trim() |> String.downcase(),
         true <-
           String.length(email) <= 255 and Regex.match?(~r/^[^\s@]+@[^\s@]+\.[^\s@]+$/, email) do
      name = if is_binary(attrs["name"]), do: String.slice(attrs["name"], 0, 255)

      changeset =
        %User{
          id: Ecto.UUID.generate(),
          email: email,
          name: name,
          password_hash: Password.hash(attrs["password"])
        }
        |> Ecto.Changeset.change()
        |> Ecto.Changeset.unique_constraint(:email)

      repo().transaction(fn ->
        case repo().insert(changeset) do
          {:ok, user} -> open(user, attrs["deviceName"])
          {:error, _} -> repo().rollback({403, "emailAlreadyRegistered"})
        end
      end)
    else
      {:error, _} = error -> error
      _ -> {:error, {400, "emailInvalid"}}
    end
  end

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

  defp authenticate_credentials(attrs) do
    email = attrs["email"] || attrs["username"]

    user =
      if is_binary(email), do: repo().get_by(User, email: String.downcase(String.trim(email)))

    cond do
      is_nil(user) or is_nil(user.password_hash) ->
        Password.hash("invalid-login")
        {:error, {403, "invalidCredentials"}}

      Password.compare(attrs["password"], user.password_hash) ->
        with :ok <- Molecule.Accounts.Factors.authenticate(user, attrs["twoFactorToken"]),
             do: password_session(user, attrs["deviceName"])

      true ->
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

  def logout(device) do
    result = repo().delete_all(from(d in Device, where: d.id == ^device.id))
    Molecule.Devices.revoked(device.id)
    result
  end

  def update(user, %{"name" => name}) when is_binary(name) do
    user
    |> Ecto.Changeset.change(name: String.slice(name, 0, 255))
    |> repo().update!()
    |> public()
  end

  def change_password(user, device, attrs) do
    with :ok <- acceptable(attrs["newPassword"], "newPasswordRequired") do
      cond do
        attrs["currentPassword"] in [nil, ""] ->
          {:error, {400, "currentPasswordRequired"}}

        is_nil(user.password_hash) or
            not Password.compare(attrs["currentPassword"], user.password_hash) ->
          {:error, {403, "currentPasswordIncorrect"}}

        true ->
          hash = Password.hash(attrs["newPassword"])

          repo().transaction(fn ->
            query =
              from(u in User, where: u.id == ^user.id and u.password_hash == ^user.password_hash)

            case repo().update_all(query,
                   set: [password_hash: hash, updated_at: DateTime.utc_now()]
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
      end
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
