defmodule MoleculeWeb.RecoveryTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn
  alias Molecule.{Accounts, Bond, Database, Email}
  @script Path.expand("../../../reference/recovery.mjs", __DIR__)
  def deliver(pid, message) do
    send(pid, {:message, message})
    {:ok, %{accepted: [message.to]}}
  end

  defp request(path, body) do
    conn(:post, path, Jason.encode!(body))
    |> Map.put(:remote_ip, {127, 0, 1, 7})
    |> put_req_header("content-type", "application/json")
    |> MoleculeWeb.Endpoint.call([])
  end

  test "recovery messages, validation, one-time consumption and revocation match npm" do
    on_exit(fn -> Bond.unbond("email") end)
    email = Ecto.UUID.generate() <> "+App@example.test"

    {:ok, {user, session}} =
      Accounts.register(%{"email" => email, "password" => Ecto.UUID.generate()})

    {json, 0} =
      System.cmd("node", [
        @script,
        email,
        System.get_env("APP_NAME", "App"),
        System.get_env("SITE_ORIGIN") || System.get_env("APP_ORIGIN", ""),
        System.get_env("EMAIL_FROM", "")
      ])

    ref = Jason.decode!(json)

    for {[path, body, expected], index} <- Enum.with_index(ref["checks"]) do
      if index == 2, do: Email.set_transport({__MODULE__, self()})
      response = request(path, body)
      assert response.status == expected["statusCode"]
      assert Jason.decode!(response.resp_body) == expected["body"]
    end

    assert_received {:message, message}
    refute_received {:message, _}
    [token] = Regex.run(~r/[a-f0-9]{64}/, message.text)

    assert Jason.decode!(Jason.encode!(message)) ==
             Jason.decode!(String.replace(Jason.encode!(ref["message"]), ref["token"], token))

    repo = Database.repo()
    stored = repo.get!(Accounts.User, user.id)
    assert stored.reset_digest == Base.encode16(:crypto.hash(:sha256, token), case: :lower)
    password = Ecto.UUID.generate()
    path = ref["resetPassword"]

    for delta <- [-3601, 120] do
      stored
      |> Ecto.Changeset.change(reset_at: DateTime.add(stored.reset_at, delta))
      |> repo.update!()

      assert request(path, %{token: token, password: password}).status == 401
    end

    repo.get!(Accounts.User, user.id)
    |> Ecto.Changeset.change(reset_at: stored.reset_at)
    |> repo.update!()

    assert request(path, %{token: token, password: String.duplicate("é", 37)}).status == 400

    statuses =
      1..2
      |> Task.async_stream(fn _ -> request(path, %{token: token, password: password}).status end,
        timeout: 30_000
      )
      |> Enum.map(fn {:ok, s} -> s end)
      |> Enum.sort()

    assert statuses == [200, 401]
    assert :error = Accounts.authenticate(session)
    assert {:ok, _} = Accounts.login(%{"email" => email, "password" => password})
    assert is_nil(repo.get!(Accounts.User, user.id).reset_digest)
  end
end
