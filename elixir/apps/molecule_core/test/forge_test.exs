defmodule Molecule.ForgeTest do
  use ExUnit.Case
  alias Molecule.GitProvider

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/forge.mjs", __DIR__)])
    %{npm: Jason.decode!(raw)}
  end

  defp json(v), do: v |> Jason.encode!() |> Jason.decode!()

  for mod <- [GitProvider.GitHub, GitProvider.GitLab, GitProvider.Gitea, GitProvider.SmolForge] do
    @mod mod
    @id mod.descriptor().id
    test "published #{@id} repository metadata, HTTP requests, normalization and errors", %{
      npm: npm
    } do
      on_exit(fn -> GitProvider.clear() end)
      ref = npm[@id]
      @mod.register()
      assert GitProvider.require_provider(@id).module == @mod
      assert json(@mod.descriptor()) == ref["descriptor"]
      assert Enum.map([nil, "fixture"], &@mod.api_headers/1) == ref["headers"]

      for [host, expected] <- ref["bases"] do
        if is_map(expected),
          do:
            assert_raise(ArgumentError, expected["error"], fn -> @mod.api_base_for_host(host) end),
          else: assert(@mod.api_base_for_host(host) == expected)
      end

      input = %{
        host: @mod.descriptor().defaultHost,
        path: "group/sub dir/r#1",
        token: "fixture",
        page: 3,
        perPage: 12,
        options: [plug: {Req.Test, @id}]
      }

      for {call, i} <- Enum.with_index(ref["calls"]) do
        Req.Test.expect(@id, fn conn ->
          assert Plug.Conn.request_url(conn) == call["url"]

          for {name, value} <- call["headers"],
              do: assert(Plug.Conn.get_req_header(conn, name) == [value])

          Req.Test.json(conn, Enum.at(ref["responses"], i))
        end)

        result = if i == 0, do: @mod.list_repositories(input), else: @mod.get_repository(input)
        assert json(result) == Enum.at(ref["results"], i)
      end

      Req.Test.stub(@id, fn c -> Plug.Conn.send_resp(c, 404, "") end)
      assert is_nil(@mod.get_repository(input))
      assert_raise RuntimeError, ~r/404/, fn -> @mod.list_repositories(input) end
      Req.Test.stub(@id, fn c -> Plug.Conn.send_resp(c, 503, "") end)
      assert_raise RuntimeError, ~r/503/, fn -> @mod.get_repository(input) end
    end
  end

  @tag :vendor
  test "GitHub returns the public Molecule repository" do
    repo =
      GitProvider.GitHub.get_repository(%{
        host: "github.com",
        path: "molecule-dev/molecule",
        token: nil
      })

    assert repo.fullName == "molecule-dev/molecule"
    assert repo.defaultBranch == "main"
    assert repo.private == false
  end
end
