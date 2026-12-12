defmodule Molecule.IntegrationsTest do
  use ExUnit.Case
  alias Molecule.{Bond, Activity, ExternalAuth, Email, DeployTarget, GitProvider}

  setup_all do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/integrations.mjs", __DIR__)])
    %{npm: Jason.decode!(json)}
  end

  setup do
    on_exit(fn ->
      for t <- ~w(logger activity-sink git-provider deploy-target external-auth email) do
        Bond.unbond_all(t)
        Bond.unexpect(t)
      end
    end)
  end

  defp json(data), do: data |> Jason.encode!() |> Jason.decode!()
  defp failure(f), do: assert_raise(ArgumentError, f).message

  defp sample(:git) do
    [
      GitProvider.get("beta"),
      GitProvider.has?("beta"),
      GitProvider.list(),
      failure(fn -> GitProvider.require_provider("other") end)
    ]
  end

  defp sample(:deploy) do
    [
      DeployTarget.get_provider("beta"),
      DeployTarget.has_provider?("beta"),
      DeployTarget.list_providers(),
      failure(fn -> DeployTarget.provider!("other") end)
    ]
  end

  for {type, key} <- [git: "git-provider", deploy: "deploy-target"] do
    @type_name type
    @key key
    test "published #{@key} lookup, replacement, errors and listing", %{npm: npm} do
      initial = sample(@type_name)

      changes =
        for p <- [%{id: "beta", v: 1}, %{id: "alpha", v: 2}, %{id: "beta", v: 3}] do
          set_and_check(@type_name, p)
          sample(@type_name)
        end

      assert json([initial | changes] ++ finish(@type_name)) == npm[@key]
    end
  end

  defp set_and_check(:git, p) do
    GitProvider.register(p)
    assert GitProvider.require_provider(p.id) == p
  end

  defp set_and_check(:deploy, p) do
    assert DeployTarget.category() == "deploy-target"
    DeployTarget.set_provider(p.id, p)
    assert DeployTarget.provider!(p.id) == p
    refute Bond.bonded?("deploy-target")
  end

  defp finish(:git) do
    GitProvider.clear()
    [sample(:git)]
  end

  defp finish(:deploy), do: []

  def verify_user_token(:error, _), do: raise("delivery failure")
  def verify_user_token(_, "expired"), do: nil
  def verify_user_token(id, input), do: %{id: id, input: input}
  def deliver(id, input), do: {:ok, verify_user_token(id, input)}

  test "published external-auth verification and provider replacement", %{npm: npm} do
    refute ExternalAuth.has_provider?()
    ExternalAuth.expect()
    assert_raise ArgumentError, &Bond.validate!/0

    missing = [
      failure(&ExternalAuth.get_provider/0),
      failure(fn -> ExternalAuth.verify_user_token("ok") end)
    ]

    rows =
      for id <- [1, 2], input <- ["ok", "expired"] do
        ExternalAuth.set_provider({__MODULE__, id})
        assert :ok = Bond.validate!()
        assert ExternalAuth.has_provider?()
        assert ExternalAuth.get_provider() == {__MODULE__, id}
        ExternalAuth.verify_user_token(input)
      end

    ExternalAuth.set_provider({__MODULE__, :error})
    error = assert_raise RuntimeError, fn -> ExternalAuth.verify_user_token("ok") end
    assert json(missing ++ rows ++ [error.message]) == npm["external-auth"]
  end

  test "published emails transport selection and delegation", %{npm: npm} do
    input = %{subject: "Test", to: ["a", "b"], html: "<b>test</b>"}
    refute Email.has_transport?()
    Email.expect()
    assert_raise ArgumentError, &Bond.validate!/0
    missing = [failure(&Email.get_transport/0), failure(fn -> Email.send_mail(input) end)]

    rows =
      for id <- [1, 2] do
        Email.set_transport({__MODULE__, id})
        assert :ok = Bond.validate!()
        assert Email.has_transport?()
        assert Email.get_transport() == {__MODULE__, id}
        assert {:ok, result} = Email.send_mail(input)
        result
      end

    Email.set_transport({__MODULE__, :error})
    error = assert_raise RuntimeError, fn -> Email.send_mail(input) end
    assert json(missing ++ rows ++ [error.message]) == npm["emails"]
  end

  def record(:fail, _), do: raise("offline")
  def record(pid, event), do: send(pid, {:event, event})

  test "published activity sink delivery and best effort warnings", %{npm: npm} do
    refute Activity.has_sink?()
    assert is_nil(Activity.get_sink())
    event = %{type: "sms", id: "a"}
    assert :ok = Activity.record(event)
    Activity.set_sink({__MODULE__, self()})
    assert Activity.has_sink?()
    assert Activity.get_sink() == {__MODULE__, self()}
    assert :ok = Activity.record(event)
    assert_received {:event, ^event}

    Bond.bond("logger", %{
      warn: fn msg, info ->
        send(self(), {:warn, [msg, info.eventId, info.eventType, info.error.message]})
      end
    })

    Activity.set_sink({__MODULE__, :fail})
    assert :ok = Activity.record(event)
    assert_received {:warn, warning}
    assert json([event, warning]) == npm["activity"]
  end
end
