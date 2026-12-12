defmodule Molecule.OAuthTest do
  use ExUnit.Case
  alias Molecule.{OAuth, HTTP, Bond}
  @behaviour HTTP
  setup_all do
    {data, 0} = System.cmd("node", [Path.expand("../../../reference/oauth.mjs", __DIR__)])
    %{reference: Jason.decode!(data)}
  end

  setup do
    old = Bond.get("http-client")
    HTTP.set_client({__MODULE__, []})
    on_exit(fn -> if old, do: HTTP.set_client(old), else: Bond.unbond("http-client") end)
  end

  defmodule Verifier do
    @behaviour Molecule.OAuth
    def server_name, do: "verification-only"

    def verify(opts, code, proof, uri),
      do:
        if(code == opts[:expected] and proof == "proof" and uri == "callback",
          do: %{oauthId: "7", oauthServer: server_name(), username: "name", oauthData: %{}}
        )
  end

  test "published OAuth type boundary permits verification without a URL builder" do
    assert {"[]\n", 0} =
             System.cmd(
               "node",
               [
                 "-e",
                 "import('@molecule/api-oauth').then(m=>console.log(JSON.stringify(Object.keys(m))))"
               ],
               cd: Path.expand("../../../reference", __DIR__)
             )

    OAuth.register(Verifier, expected: "accepted")
    on_exit(fn -> Bond.unbond("oauth", Verifier.server_name()) end)
    assert OAuth.get_authorize_url(Verifier.server_name(), %{"state" => "state"}) == nil
    assert OAuth.verify(Verifier.server_name(), "rejected") == nil

    assert %{oauthId: "7", username: "name", oauthServer: "verification-only", oauthData: %{}} =
             OAuth.verify(Verifier.server_name(), "accepted", "proof", "callback")
  end

  def request(_, url, opts) do
    calls = Process.get(:calls)
    i = length(calls)
    Process.put(:calls, [Map.put(opts, "url", url) | calls])
    input = Process.get(:fixture)

    if input["failure"] == i,
      do:
        raise(HTTP.Error,
          message: "failure local+fixture fixture-code",
          response: %{status: input["status"], data: %{"error" => input["error"]}}
        )

    data =
      if Process.get(:server) == "twitter",
        do: %{"data" => input["profile"]},
        else: input["profile"]

    %{data: Enum.fetch!([input["token"], data, input["emails"]], i)}
  end

  defp execute(key, input) do
    value =
      if params = input["params"],
        do: OAuth.get_authorize_url(key, params),
        else: OAuth.verify(key, "fixture-code", input["verifier"], input["redirectUri"])

    %{value: value}
  rescue
    e ->
      %{error: Exception.message(e), status: Map.get(e, :status)}
      |> Map.reject(fn {_, v} -> is_nil(v) end)
  end

  for mod <- [
        OAuth.GitHub,
        OAuth.GitLab,
        OAuth.Discord,
        OAuth.Google,
        OAuth.Facebook,
        OAuth.Slack,
        OAuth.LinkedIn,
        OAuth.Twitter
      ] do
    @mod mod
    test "published #{mod.server_name()} authorization, grant exchange and profile contracts", %{
      reference: all
    } do
      key = @mod.server_name()
      assert all[key]["server"] == key
      previous = Bond.get("oauth", key)

      on_exit(fn ->
        if previous, do: Bond.bond("oauth", key, previous), else: Bond.unbond("oauth", key)
      end)

      Process.put(:server, key)

      for row <- all[key]["rows"] do
        input = row["input"]
        OAuth.register(@mod, env: input["env"])
        Process.put(:fixture, input)
        Process.put(:calls, [])
        result = execute(key, input)
        assert Process.get(:calls) |> Enum.reverse() == row["calls"]
        assert Jason.decode!(Jason.encode!(result)) == row["outcome"]
      end
    end
  end
end
