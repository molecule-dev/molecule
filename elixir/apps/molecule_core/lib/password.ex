defmodule Molecule.Password do
  @moduledoc "Password hashing and verification via the current application bond."
  alias Molecule.Bond
  @callback hash(String.t(), number()) :: String.t()
  @callback max_bytes() :: pos_integer()
  @optional_callbacks max_bytes: 0
  def check_size(password) do
    module = provider!()

    if Code.ensure_loaded?(module) and function_exported?(module, :max_bytes, 0) and
         byte_size(password) > module.max_bytes() do
      {:error, {400, "passwordTooLong", %{"max" => to_string(module.max_bytes())}}}
    else
      :ok
    end
  end

  @callback compare(String.t(), String.t()) :: boolean()
  def set_provider(module), do: Bond.bond("password", module)
  def has_provider?, do: Bond.bonded?("password")
  def provider!, do: Bond.fetch!("password")

  def rounds do
    case Float.parse(String.trim(System.get_env("SALT_ROUNDS", "12"))) do
      {n, ""} when n != 0 -> n |> max(10) |> min(16) |> normalize()
      _ -> 12
    end
  end

  defp normalize(n) when trunc(n) == n, do: trunc(n)
  defp normalize(n), do: n
  def hash(password, cost \\ rounds()), do: provider!().hash(password, cost)
  def compare(password, hash), do: provider!().compare(password, hash)
end

defmodule Molecule.Password.Bcrypt do
  @behaviour Molecule.Password
  @impl true
  def max_bytes, do: 72

  def hash(password) do
    cost = Molecule.Password.rounds()
    hash(password, if(is_integer(cost), do: cost, else: 12))
  end

  @impl true
  def hash(password, _) when not is_binary(password),
    do: raise(ArgumentError, "hash() needs the password as a string, received #{type(password)}.")

  def hash(password, _) when byte_size(password) > 72,
    do: raise(ArgumentError, "bcrypt passwords must be at most 72 UTF-8 bytes.")

  def hash(password, cost) when cost in 4..16 do
    Bcrypt.hash_pwd_salt(password, log_rounds: cost)
  rescue
    e ->
      Molecule.Analytics.track_bond_failure(%{
        bond: "password-bcrypt",
        operation: "hash",
        error: %{name: "Error", message: "bcrypt hashing failed."}
      })

      reraise e, __STACKTRACE__
  end

  def hash(_, _),
    do: raise(ArgumentError, "Explicit bcrypt cost must be an integer from 4 to 16.")

  defp type(nil), do: "null"
  defp type(v) when is_number(v), do: "number"
  defp type(v) when is_boolean(v), do: "boolean"
  defp type(_), do: "object"
  @impl true
  def compare(_, hash) when not is_binary(hash),
    do:
      raise(
        ArgumentError,
        "compare() needs the stored hash as a string, received #{type(hash)}. An account without a password (an OAuth-only row) has to be handled before calling compare() — this is a wiring bug, not a wrong password."
      )

  def compare(password, hash) when is_binary(password) and byte_size(password) <= 72 do
    Bcrypt.verify_pass(password, hash)
  rescue
    ArgumentError -> false
  end

  def compare(_, _), do: false
end

defmodule Molecule.Password.Scrypt do
  @moduledoc "Scrypt hashes with bounded parameters and legacy bcrypt verification."
  @behaviour Molecule.Password
  @prefix "$scrypt$32768$8$3$"
  defp derive(text, salt), do: :scrypt.scrypt(text, salt, 32768, 8, 3, 32)
  @impl true
  def hash(text, _rounds \\ nil) do
    salt = :crypto.strong_rand_bytes(16)

    @prefix <>
      Base.encode16(salt, case: :lower) <> "$" <> Base.encode16(derive(text, salt), case: :lower)
  end

  @impl true
  def compare(text, @prefix <> <<salt::binary-size(32), "$", expected::binary-size(64)>>)
      when is_binary(text) do
    with {:ok, bytes} <- Base.decode16(salt, case: :lower),
         {:ok, key} <- Base.decode16(expected, case: :lower) do
      :crypto.hash_equals(derive(text, bytes), key)
    else
      _ -> false
    end
  end

  def compare(text, hash) when is_binary(hash) do
    Regex.match?(~r/^\$2[aby]\$(?:0[4-9]|1[0-6])\$[.\/A-Za-z0-9]{53}$/, hash) and
      Molecule.Password.Bcrypt.compare(text, hash)
  end

  def compare(_, _), do: false
end
