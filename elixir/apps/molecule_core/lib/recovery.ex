defmodule Molecule.Database.RecoveryMigration do
  use Ecto.Migration

  def change do
    alter table(:molecule_users) do
      add(:reset_digest, :string, size: 64)
      add(:reset_at, :utc_datetime_usec)
    end

    create(index(:molecule_users, [:reset_digest]))
  end
end

defmodule Molecule.Accounts.Recovery do
  @moduledoc "Password recovery through the email bond with one-hour, single-use digests."
  alias Molecule.{Accounts, Email, Password}
  alias Molecule.Accounts.{User, Device}
  import Molecule.Database, only: [repo: 0]
  import Ecto.Query
  @invalid {:error, {401, "invalidToken"}}
  @success {:ok, %{success: true}}

  def request(email) when not is_binary(email) or email == "",
    do: {:error, {400, "emailRequired"}}

  def request(email) do
    if Email.has_transport?() do
      if user = repo().get_by(User, email: String.downcase(String.trim(email))) do
        token = Base.encode16(:crypto.strong_rand_bytes(32), case: :lower)

        {1, _} =
          repo().update_all(from(u in User, where: u.id == ^user.id),
            set: [reset_digest: digest(token), reset_at: DateTime.utc_now(:microsecond)]
          )

        deliver(user, email, token)
      end

      @success
    else
      {:error, {501, "passwordResetUnavailable"}}
    end
  rescue
    _ -> {:error, {500, "failedToProcessPasswordReset"}}
  end

  defp digest(token), do: :crypto.hash(:sha256, token) |> Base.encode16(case: :lower)

  defp deliver(user, email, token) do
    Email.deliver(message(email, user.email, token))
  rescue
    _ -> :ok
  end

  def message(to, address, token) do
    origin =
      case System.get_env("SITE_ORIGIN") do
        empty when empty in [nil, ""] -> System.get_env("APP_ORIGIN", "")
        site -> site
      end

    sender = "no-reply@" <> (URI.parse(origin).host || "localhost")

    url =
      origin <>
        "/reset-password?token=" <>
        token <> "&email=" <> URI.encode(address, &URI.char_unreserved?/1)

    messages = Molecule.Locales.messages!("user", "en")

    t = fn suffix ->
      Map.fetch!(messages, "user.email.passwordReset" <> suffix)
      |> String.replace("{{token}}", token)
      |> String.replace("{{appName}}", System.get_env("APP_NAME", "App"))
      |> String.replace("{{url}}", url)
    end

    link = fn suffix -> if origin == "", do: "", else: t.(suffix) end

    %{
      from: System.get_env("EMAIL_FROM", sender),
      to: to,
      subject: t.("Subject"),
      subjectKey: "user.email.passwordResetSubject",
      text: t.("Text") <> "\n\n" <> link.("Link"),
      textKey: "user.email.passwordResetText",
      html: t.("Html") <> link.("HtmlLink"),
      htmlKey: "user.email.passwordResetHtml"
    }
  end

  def reset(token, _) when not is_binary(token) or token == "",
    do: {:error, {400, "tokenRequired"}}

  def reset(token, password) do
    with :ok <- Accounts.validate(password, "newPasswordRequired") do
      hash = digest(token)

      case repo().get_by(User, reset_digest: hash) do
        %User{reset_at: %DateTime{} = timestamp} = user ->
          age = DateTime.diff(DateTime.utc_now(), timestamp, :millisecond)

          if age in 0..3_600_000 and :crypto.hash_equals(user.reset_digest, hash),
            do: finish(user.id, hash, password),
            else: @invalid

        _ ->
          @invalid
      end
    end
  rescue
    _ -> {:error, {500, "failedToUpdatePassword"}}
  end

  defp finish(id, hash, password) do
    with :ok <- Password.check_size(password), do: consume(id, hash, Password.hash(password))
  end

  defp consume(id, digest, password_hash) do
    repo().transaction(fn ->
      query = from(u in User, where: u.id == ^id and u.reset_digest == ^digest)

      case repo().update_all(query,
             set: [password_hash: password_hash, reset_digest: nil, reset_at: nil]
           ) do
        {1, _} ->
          repo().delete_all(from(d in Device, where: d.user_id == ^id))
          %{success: true}

        _ ->
          repo().rollback({401, "invalidToken"})
      end
    end)
    |> Molecule.Devices.notify_after_commit()
  end
end
