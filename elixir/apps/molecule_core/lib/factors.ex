defmodule Molecule.Database.FactorMigration do
  use Ecto.Migration

  def change do
    alter table(:molecule_users) do
      add(:pending_factor, :string)
      add(:active_factor, :string)
      add(:last_factor_step, :bigint)
    end
  end
end

defmodule Molecule.Accounts.Factors do
  @moduledoc "Enrollment and login share an atomic, monotonically increasing OTP cursor."
  import Ecto.Query
  import Molecule.Database, only: [repo: 0]
  alias Molecule.Accounts.User
  alias Molecule.TwoFactor

  def status(user),
    do: %{
      twoFactorEnabled: not is_nil(user.active_factor),
      hasPendingTwoFactor: not is_nil(user.pending_factor)
    }

  def authenticate(%User{active_factor: nil}, _), do: :ok
  def authenticate(_, token) when token in [nil, ""], do: :challenge

  def authenticate(user, token) do
    if is_binary(token) and consume(user, :active_factor, token, []),
      do: :ok,
      else: {:error, {403, "invalidTwoFactorToken"}}
  rescue
    _ -> {:error, {500, "twoFactorVerificationUnavailable"}}
  end

  def change(user, params) do
    case params do
      %{"action" => "setup"} ->
        secret = TwoFactor.generate_secret()

        urls =
          TwoFactor.get_urls(%{
            username: user.username || user.id,
            service: System.get_env("APP_NAME", "App"),
            secret: secret
          })

        {1, _} =
          repo().update_all(from(u in User, where: u.id == ^user.id),
            set: [pending_factor: secret]
          )

        {:ok, Map.put(urls, :secret, secret)}

      %{"action" => action} when action in ["enable", "disable"] ->
        toggle(user, action, params["token"])

      _ ->
        {:error, {400, "invalidAction"}}
    end
  rescue
    _ -> {:error, {500, "twoFactorOperationFailed"}}
  end

  defp toggle(_, _, token) when not is_binary(token) or token == "",
    do: {:error, {400, "tokenRequired"}}

  defp toggle(%User{pending_factor: nil}, "enable", _),
    do: {:error, {400, "noPendingTwoFactorSetup"}}

  defp toggle(%User{active_factor: nil}, "disable", _), do: {:error, {400, "twoFactorNotEnabled"}}

  defp toggle(user, action, token) do
    enable = action == "enable"
    source = if enable, do: :pending_factor, else: :active_factor
    next = if enable, do: user.pending_factor

    updates = [
      pending_factor: nil,
      active_factor: next,
      updated_at: DateTime.utc_now(:microsecond)
    ]

    if consume(user, source, token, updates),
      do: {:ok, %{twoFactorEnabled: enable}},
      else: {:error, {403, "invalidToken"}}
  end

  defp consume(user, source, token, updates) do
    secret = Map.fetch!(user, source)

    result =
      TwoFactor.verify(%{secret: secret, token: token, afterTimeStep: user.last_factor_step})

    case result do
      %{valid: true} = valid ->
        base = from(u in User, where: u.id == ^user.id and field(u, ^source) == ^secret)

        {query, changes} =
          case valid[:timeStep] do
            nil ->
              {base, updates}

            step when is_integer(step) and step >= 0 ->
              guarded =
                from(u in base, where: is_nil(u.last_factor_step) or u.last_factor_step < ^step)

              {guarded, [{:last_factor_step, step} | updates]}
          end

        changes == [] or match?({1, _}, repo().update_all(query, set: changes))

      _ ->
        false
    end
  end
end
