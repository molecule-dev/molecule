package githubactions

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestNodeWorkflowTemplates(t *testing.T) {
	nodeCI := NodeCI()
	project := NodeProjectCI(NodeProjectOptions{Database: true, Browser: true})
	matrix := NodeMatrixCI([]string{"20.10", "22", "24"})
	release := NodeRelease()
	integration := IntegrationTests()
	for _, config := range []Workflow{nodeCI, project, matrix, release, integration} {
		content, err := Generate(config)
		var roundTrip Workflow
		if err != nil || yaml.Unmarshal(content, &roundTrip) != nil || roundTrip.Name != config.Name || len(roundTrip.Jobs) != 1 {
			t.Fatalf("could not serialize workflow %q: %v", config.Name, err)
		}
	}
	if depth := CheckoutDepth(0); depth.With["fetch-depth"] != 0 || depth.With["persist-credentials"] != false {
		t.Fatal("checkout did not retain its history depth and credential policy")
	}
	if step := CacheNodeModules(); step.Uses != "actions/cache@v4" || step.With["path"] != "node_modules" {
		t.Fatal("explicit node_modules cache is missing its target")
	}
	job := project.Jobs["build"]
	runs := make([]string, 0, len(job.Steps))
	for _, step := range job.Steps {
		runs = append(runs, step.Run)
	}
	for _, run := range []string{"npm ci", "npm run lint", "npm run typecheck", "npm run build", "npm run db:setup", "npm test",
		"npx --no-install playwright install --with-deps chromium", "npm run test:e2e"} {
		if !slices.Contains(runs, run) {
			t.Fatalf("project workflow did not include %s", run)
		}
	}
	if job.Services["postgres"].Image != "postgres:16" || job.Env["DATABASE_URL"] == "" ||
		integration.Jobs["test"].Services["redis"].Image != "redis:7" || integration.Jobs["test"].Env["REDIS_URL"] == "" {
		t.Fatal("database and Redis-backed checks lost their service settings")
	}
	configured, err := ToYAML(matrix)
	var decoded Workflow
	if err != nil || yaml.Unmarshal(configured, &decoded) != nil || decoded.Jobs["test"].Strategy.Matrix["node-version"][0] != "20.10" {
		t.Fatal("matrix converted a Node version to a number")
	}
	steps := release.Jobs["release"].Steps
	if release.On.PullRequest != nil || !slices.Equal(release.On.Push.Tags, []string{"v*"}) ||
		steps[1].With["registry-url"] != "https://registry.npmjs.org" || steps[len(steps)-1].Env["NODE_AUTH_TOKEN"] != "${{ secrets.NPM_TOKEN }}" {
		t.Fatal("tag publishing lost the registry credential contract")
	}
	if path, err := WorkflowPath("staging-deploy"); err != nil || filepath.ToSlash(path) != ".github/workflows/staging-deploy.yml" {
		t.Fatal("workflow path did not stay under the repository workflow directory")
	}
}

func TestStagingWorkflowUsesScopedBranchAndRunner(t *testing.T) {
	if _, err := StagingDeploy(StagingOptions{}); err == nil {
		t.Fatal("Docker Compose staging accepted an unspecified persistent runner")
	}
	options := StagingOptions{Driver: "docker-compose", RunsOn: []string{"self-hosted", "go-staging"}, ExcludeBranches: []string{"main", "go-release/**"}}
	deploy, err := StagingDeploy(options)
	if err != nil || !slices.Equal(deploy.On.Push.Branches, []string{"**", "!main", "!go-release/**"}) || !*deploy.Concurrency.CancelInProgress {
		t.Fatal("staging deploy did not preserve branch filters and concurrency")
	}
	steps := deploy.Jobs["deploy"].Steps
	stage := steps[len(steps)-1]
	if deploy.Permissions["pull-requests"] != "" || strings.Contains(stage.Run, "${{") ||
		stage.Env["MOLECULE_STAGE_BRANCH"] != "${{ github.ref_name }}" || stage.Env["MOLECULE_STAGE_DRIVER"] != "docker-compose" {
		t.Fatal("staging changed branch scope or granted unnecessary comment permission")
	}
	options.CommentOnPR = true
	commenting, err := StagingDeploy(options)
	if err != nil || commenting.Permissions["pull-requests"] != "write" || len(commenting.Jobs["deploy"].Steps) != len(steps)+1 {
		t.Fatal("staging did not configure opted-in PR comments")
	}
	teardown, err := StagingTeardown(options)
	if err != nil || teardown.On.Delete == nil || !slices.Equal(teardown.On.PullRequest.Types, []string{"closed"}) {
		t.Fatal("staging cleanup did not bind the closing events")
	}
	job := teardown.Jobs["teardown"]
	if job.Steps[0].With["ref"] != "${{ github.event.repository.default_branch }}" ||
		!strings.Contains(job.If, "github.event.pull_request.head.repo.full_name == github.repository") ||
		strings.Contains(job.Steps[len(job.Steps)-1].Run, "${{") {
		t.Fatal("staging teardown used untrusted branch code or shell interpolation")
	}
	for _, config := range []Workflow{deploy, commenting, teardown} {
		content, err := Generate(config)
		if err != nil || !strings.Contains(string(content), "runs-on:") {
			t.Fatalf("could not serialize staging template %q", config.Name)
		}
	}
}
