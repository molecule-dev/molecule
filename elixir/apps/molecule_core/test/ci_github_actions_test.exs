defmodule Molecule.CI.GitHubActionsTest do
  use ExUnit.Case, async: true
  alias Molecule.CI.GitHubActions

  test "published GitHub Actions workflow templates, step builders and YAML serialization" do
    fixture =
      File.read!(Application.app_dir(:molecule_core, "priv/workflows.json"))
      |> Jason.decode!()

    assert GitHubActions.to_map(GitHubActions.ci()) == fixture["ci"]
    assert GitHubActions.to_map(GitHubActions.ci_matrix()) == fixture["ciMatrix"]
    assert GitHubActions.to_map(GitHubActions.integration_tests()) == fixture["integrationTests"]

    assert GitHubActions.to_map(GitHubActions.project_ci(%{database: true, e2e: true})) ==
             fixture["projectCi"]

    assert GitHubActions.to_map(GitHubActions.release()) == fixture["release"]
    assert GitHubActions.to_map(GitHubActions.staging_deploy()) == fixture["stagingDeploy"]
    assert GitHubActions.to_map(GitHubActions.staging_teardown()) == fixture["stagingTeardown"]
    assert GitHubActions.to_map(GitHubActions.cache_node_modules()) == fixture["cacheNodeModules"]

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/ci_github_actions.mjs", __DIR__)])

    ref = Jason.decode!(raw)
    assert Enum.map(["ci", "release"], &GitHubActions.workflow_path/1) == ref["paths"]
    assert GitHubActions.to_map(GitHubActions.cache_node_modules()) == ref["cacheStep"]

    built = %{
      "ci" => GitHubActions.ci(),
      "projectCi-bare" => GitHubActions.project_ci(),
      "projectCi-full" => GitHubActions.project_ci(%{database: true, e2e: true}),
      "ciMatrix-default" => GitHubActions.ci_matrix(),
      "ciMatrix-custom" => GitHubActions.ci_matrix(["22", "24"]),
      "release" => GitHubActions.release(),
      "integrationTests" => GitHubActions.integration_tests(),
      "stagingDeploy-default" => GitHubActions.staging_deploy(),
      "stagingDeploy-custom" =>
        GitHubActions.staging_deploy(%{driver: "fly", excludeBranches: ["release/*", "wip"]}),
      "stagingTeardown" => GitHubActions.staging_teardown(),
      "mobileRelease-default" => GitHubActions.mobile_release(),
      "mobileRelease-android" =>
        GitHubActions.mobile_release(%{
          appDir: ".",
          platforms: ["android"],
          androidTrack: "beta"
        })
    }

    for %{"name" => name, "config" => cfg, "yaml" => expected_yaml} <- ref["samples"] do
      wf = Map.fetch!(built, name)
      assert GitHubActions.to_map(wf) == cfg
      assert GitHubActions.generate_workflow(wf) == expected_yaml
    end

    for %{"obj" => obj, "yaml" => expected_yaml} <- ref["yamlEdges"] do
      ordered =
        for k <- ~w(a b c d e f g h i j multi trailingNl indented empty list short),
            Map.has_key?(obj, k),
            do: {k, obj[k]}

      assert GitHubActions.to_yaml(ordered) == expected_yaml
    end
  end
end
