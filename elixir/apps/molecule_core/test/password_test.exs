defmodule Molecule.PasswordTest do
  use ExUnit.Case
  alias Molecule.Password
  alias Molecule.Password.{Bcrypt, Scrypt}

  defmodule Probe do
    @behaviour Molecule.Password
    @impl true
    def hash(_, n), do: n
    @impl true
    def compare(a, b), do: a == b
  end

  test "cost bounds, password dispatch, scrypt and bcrypt migration match npm" do
    text = "example-ü-🔐"
    old = Bcrypt.hash(text, 5)
    encoded = Scrypt.hash(text)

    {json, 0} =
      System.cmd("node", [Path.expand("../../../reference/passwords.mjs", __DIR__), encoded, old])

    ref = Jason.decode!(json)
    previous = Password.provider!()
    rounds = System.get_env("SALT_ROUNDS")

    on_exit(fn ->
      Password.set_provider(previous)
      if rounds, do: System.put_env("SALT_ROUNDS", rounds), else: System.delete_env("SALT_ROUNDS")
    end)

    Molecule.Bond.unbond("password")
    initial = Password.has_provider?()
    assert_raise ArgumentError, ref["missing"], &Password.provider!/0
    Password.set_provider(Probe)

    for [value, cost] <- ref["rounds"] do
      System.put_env("SALT_ROUNDS", value)
      assert Password.hash(text) == cost
    end

    assert Password.hash(text, 5) == ref["explicit"]

    assert [
             initial,
             Password.has_provider?(),
             Password.compare("a", "a"),
             Password.compare("a", "b")
           ] == ref["flags"]

    Password.set_provider(Bcrypt)

    callbacks = [
      fn -> Password.hash(text, 3) end,
      fn -> Password.hash(text, 17) end,
      fn -> Password.hash(text, 4.5) end,
      fn -> Password.hash(String.duplicate("ü", 37)) end,
      fn -> Password.hash(nil) end,
      fn -> Password.compare(text, nil) end
    ]

    assert Enum.map(callbacks, &assert_raise(ArgumentError, &1).message) == ref["rejected"]
    Password.set_provider(Scrypt)

    assert [
             Password.compare(text, encoded),
             Password.compare("other", encoded),
             Password.compare(text, old),
             Password.compare(text, "invalid")
           ] == ref["matches"]

    assert ref["matches"] == [true, false, true, false]
    assert Password.compare(text, ref["encoded"])
    refute Password.compare("wrong", ref["encoded"])
    refute Password.compare(text, String.replace(encoded, "32768", "65536"))
  end
end
