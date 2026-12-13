using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class CiGithubActionsTests
{
  [Fact]
  public async Task PublishedGithubActionsWorkflows()
  {
    var expected = JsonNode.Parse(await Published.Run("ci-workflows.mjs"))!.AsObject();
    var custom = new JsonObject
    {
      ["name"] = "Edge YAML",
      ["on"] = new JsonObject
      {
        ["push"] = new JsonObject { ["branches"] = new JsonArray("main", "**", "release/v1") },
        ["schedule"] = new JsonArray(new JsonObject { ["cron"] = "0 0 * * *" }),
      },
      ["env"] = new JsonObject
      {
        ["EMPTY"] = "",
        ["SPACE"] = " padded ",
        ["COLON"] = "a:b",
        ["HASH"] = "a#b",
        ["QUOTES"] = "it's \"quoted\"",
        ["BOOL"] = "true",
        ["ON_WORD"] = "on",
        ["TILDE"] = "~",
        ["VER"] = "20.10",
        ["HEX"] = "0x1A",
        ["INF"] = ".inf",
        ["NAN"] = ".nan",
        ["DASH"] = "- item",
        ["MULTILINE_STRIP"] = "echo one\necho two",
        ["MULTILINE_CLIP"] = "echo one\n\necho two\n",
        ["MULTILINE_INDENTED"] = "  indented\nline2",
        ["MULTILINE_TRAILING"] = "line1 \nline2",
        ["MULTILINE_DOUBLE_NL"] = "line1\n\n",
        ["MULTILINE_CTRL"] = "line1\u0007\nline2",
        ["EMPTY_OBJ"] = new JsonObject(),
        ["EMPTY_ARR"] = new JsonArray(),
        ["FLOW_SPECIAL"] = new JsonArray("a,b", "plain", "20.10"),
        ["LONG_ARR"] = new JsonArray("a", "b", "c", "d"),
        ["NESTED_STEP"] = new JsonObject
        {
          ["runs-on"] = "ubuntu-latest",
          ["steps"] = new JsonArray(
            CiGithubActions.CommonSteps.Checkout(0),
            CiGithubActions.CommonSteps.SetupNode("20.10", "https://registry.npmjs.org"),
            CiGithubActions.CommonSteps.SetupJava("17", "zulu"),
            CiGithubActions.CommonSteps.SetupRuby("3.4", false),
            CiGithubActions.CommonSteps.CacheNodeModules(),
            CiGithubActions.CommonSteps.StageUp("fly"),
            CiGithubActions.CommonSteps.StageDown()),
        },
      },
      ["jobs"] = new JsonObject
      {
        ["build"] = new JsonObject
        {
          ["runs-on"] = "ubuntu-latest",
          ["steps"] = new JsonArray(
            CiGithubActions.CommonSteps.Checkout(),
            CiGithubActions.CommonSteps.NpmInstall(),
            CiGithubActions.CommonSteps.NpmLint(),
            CiGithubActions.CommonSteps.NpmBuild(),
            CiGithubActions.CommonSteps.NpmTest()),
        },
      },
    };

    Assert.Equal(expected["paths"]![0]!.GetValue<string>(), CiGithubActions.WorkflowPath("ci"));
    Assert.Equal(expected["paths"]![1]!.GetValue<string>(), CiGithubActions.WorkflowPath("mobile-release"));
    Assert.Equal(expected["ci"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.Ci()));
    Assert.Equal(expected["projectCiDefault"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.ProjectCi()));
    Assert.Equal(expected["projectCiFull"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.ProjectCi(database: true, e2e: true)));
    Assert.Equal(expected["ciMatrixDefault"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.CiMatrix()));
    Assert.Equal(expected["ciMatrixCustom"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.CiMatrix(["20.10", "22"])));
    Assert.Equal(expected["release"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.Release()));
    Assert.Equal(expected["integrationTests"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.IntegrationTests()));
    Assert.Equal(expected["stagingDeployDefault"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.StagingDeploy()));
    Assert.Equal(expected["stagingDeployCustom"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.StagingDeploy("fly", ["main", "docs/**"])));
    Assert.Equal(expected["stagingTeardown"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.StagingTeardown()));
    Assert.Equal(expected["mobileDefault"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.MobileRelease()));
    Assert.Equal(expected["mobileCustom"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(CiGithubActions.Workflows.MobileRelease(new(".", ["android"], "24", "17", "3.2", "macos-14", "beta", "app-v*"))));
    Assert.Equal(expected["customYaml"]!.GetValue<string>(), CiGithubActions.ToYaml(custom));
    Assert.Equal(expected["customGenerated"]!.GetValue<string>(), CiGithubActions.GenerateWorkflow(custom));
  }
}
