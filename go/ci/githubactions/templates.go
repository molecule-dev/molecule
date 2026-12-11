package githubactions

import (
	"errors"
	"slices"
	"strings"
)

// CheckoutDepth keeps the checkout isolated and sets its history depth.
func CheckoutDepth(depth int) Step {
	step := Checkout()
	step.With["fetch-depth"] = depth
	return step
}

// SetupNodeRegistry configures a registry before a subsequent publishing step.
func SetupNodeRegistry(version, lockfile, registry string) Step {
	step := SetupNode(version, lockfile)
	if registry != "" {
		step.With["registry-url"] = registry
	}
	return step
}

func NPMInstall() Step { return Step{Name: "Install dependencies", Run: "npm ci"} }
func NPMBuild() Step   { return Step{Name: "Build", Run: "npm run build"} }
func NPMTest() Step    { return Step{Name: "Run tests", Run: "npm test"} }
func NPMLint() Step    { return Step{Name: "Lint", Run: "npm run lint"} }

// CacheNodeModules is for npm install pipelines that do not replace node_modules.
func CacheNodeModules() Step {
	return Step{Name: "Cache node_modules", Uses: "actions/cache@v4", With: map[string]any{
		"path": "node_modules", "key": "${{ runner.os }}-node-${{ hashFiles('**/package-lock.json') }}",
		"restore-keys": "${{ runner.os }}-node-",
	}}
}

func nodeWorkflow(name, jobName string, job Job) Workflow {
	return Workflow{Name: name, On: Trigger{Push: &Filters{Branches: []string{"main"}}, PullRequest: &Filters{Branches: []string{"main"}}},
		Permissions: map[string]string{"contents": "read"}, Jobs: map[string]Job{jobName: job}}
}

func NodeCI() Workflow {
	return nodeWorkflow("CI", "build", Job{RunsOn: "ubuntu-latest", Steps: []Step{
		Checkout(), SetupNode("20", ""), NPMInstall(), NPMBuild(), NPMTest(),
	}})
}

// NodeProjectOptions enables the scripts that a particular scaffold includes.
type NodeProjectOptions struct{ Database, Browser bool }

func NodeProjectCI(options NodeProjectOptions) Workflow {
	job := Job{RunsOn: "ubuntu-latest", Steps: []Step{
		Checkout(), SetupNode("20", ""), NPMInstall(), NPMLint(), {Name: "Type-check", Run: "npm run typecheck"}, NPMBuild(),
	}}
	if options.Database {
		job.Services = map[string]Service{"postgres": postgres("molecule", "molecule", "app_test")}
		job.Env = map[string]string{"DATABASE_URL": "postgres://molecule:molecule@localhost:5432/app_test"}
		job.Steps = append(job.Steps, Step{Name: "Run database migrations", Run: "npm run db:setup"})
	}
	job.Steps = append(job.Steps, NPMTest())
	if options.Browser {
		job.Steps = append(job.Steps, Step{Name: "Install Playwright browsers", Run: "npx --no-install playwright install --with-deps chromium"},
			Step{Name: "Run E2E tests", Run: "npm run test:e2e"})
	}
	return nodeWorkflow("CI", "build", job)
}

func NodeMatrixCI(versions []string) Workflow {
	if len(versions) == 0 {
		versions = []string{"20", "22", "24"}
	}
	matrix := make([]any, len(versions))
	for index, version := range versions {
		matrix[index] = version
	}
	failFast := false
	setup := SetupNode("${{ matrix.node-version }}", "")
	setup.Name = "Setup Node.js ${{ matrix.node-version }}"
	return nodeWorkflow("CI Matrix", "test", Job{RunsOn: "ubuntu-latest", Strategy: &Strategy{
		Matrix: map[string][]any{"node-version": matrix}, FailFast: &failFast,
	}, Steps: []Step{Checkout(), setup, NPMInstall(), NPMBuild(), NPMTest()}})
}

func NodeRelease() Workflow {
	config := nodeWorkflow("Release", "release", Job{RunsOn: "ubuntu-latest", Steps: []Step{
		Checkout(), SetupNodeRegistry("20", "", "https://registry.npmjs.org"), NPMInstall(), NPMBuild(), NPMTest(),
		{Name: "Publish to npm", Run: "npm publish --access public", Env: map[string]string{"NODE_AUTH_TOKEN": "${{ secrets.NPM_TOKEN }}"}},
	}})
	config.On = Trigger{Push: &Filters{Tags: []string{"v*"}}}
	return config
}

func IntegrationTests() Workflow {
	return nodeWorkflow("Integration Tests", "test", Job{RunsOn: "ubuntu-latest", Services: map[string]Service{
		"postgres": postgres("test", "test", "test"),
		"redis": {Image: "redis:7", Ports: []string{"6379:6379"},
			Options: `--health-cmd "redis-cli ping" --health-interval 5s --health-timeout 5s --health-retries 10`},
	}, Env: map[string]string{"DATABASE_URL": "postgresql://test:test@localhost:5432/test", "REDIS_URL": "redis://localhost:6379"},
		Steps: []Step{Checkout(), SetupNode("20", ""), NPMInstall(), NPMBuild(), {Name: "Run integration tests", Run: "npm run test:integration"}}})
}

func postgres(user, password, database string) Service {
	return Service{Image: "postgres:16", Ports: []string{"5432:5432"},
		Env:     map[string]string{"POSTGRES_USER": user, "POSTGRES_PASSWORD": password, "POSTGRES_DB": database},
		Options: "--health-cmd pg_isready --health-interval 5s --health-timeout 5s --health-retries 10"}
}

// StagingOptions selects the deployment transport and runner.
type StagingOptions struct {
	Driver          string
	RunsOn          any
	ExcludeBranches []string
	CommentOnPR     bool
}

func stagingRunner(options StagingOptions) (any, error) {
	if options.RunsOn == nil {
		if options.Driver == "" || options.Driver == "docker-compose" {
			return nil, errors.New("github actions: Docker Compose staging needs a persistent runner")
		}
		return "ubuntu-latest", nil
	}
	if !nonemptyRunner(options.RunsOn) {
		return nil, errors.New("github actions: staging runner is invalid")
	}
	if labels, ok := options.RunsOn.([]string); ok {
		return slices.Clone(labels), nil
	}
	return options.RunsOn, nil
}

func StagingDeploy(options StagingOptions) (Workflow, error) {
	runner, err := stagingRunner(options)
	if err != nil {
		return Workflow{}, err
	}
	branches := []string{"**"}
	for _, exclusion := range options.ExcludeBranches {
		if exclusion = strings.TrimPrefix(exclusion, "!"); exclusion != "" {
			branches = append(branches, "!"+exclusion)
		}
	}
	permissions := map[string]string{"contents": "read"}
	steps := []Step{Checkout(), SetupNode("20", ""), NPMInstall(), NPMBuild(), StageUp(options.Driver)}
	if options.CommentOnPR {
		permissions["pull-requests"] = "write"
		steps = append(steps, Step{Name: "Comment PR with staging URL", Uses: "actions/github-script@v7",
			With: map[string]any{"script": stagingComment}})
	}
	cancel := true
	return Workflow{Name: "Staging Deploy", On: Trigger{Push: &Filters{Branches: branches, PathsIgnore: []string{"docs/**", "*.md"}}},
		Concurrency: &Concurrency{Group: "staging-${{ github.ref_name }}", CancelInProgress: &cancel}, Permissions: permissions,
		Jobs: map[string]Job{"deploy": {RunsOn: runner, If: "github.ref != 'refs/heads/main'", Steps: steps}}}, nil
}

func StagingTeardown(options StagingOptions) (Workflow, error) {
	runner, err := stagingRunner(options)
	if err != nil {
		return Workflow{}, err
	}
	checkout := Checkout()
	checkout.With["ref"] = "${{ github.event.repository.default_branch }}"
	guard := "(github.event_name == 'delete' && github.event.ref_type == 'branch') || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)"
	return Workflow{Name: "Staging Teardown", On: Trigger{PullRequest: &Filters{Types: []string{"closed"}}, Delete: &struct{}{}},
		Permissions: map[string]string{"contents": "read"}, Jobs: map[string]Job{"teardown": {RunsOn: runner, If: guard,
			Steps: []Step{checkout, SetupNode("20", ""), NPMInstall(), StageDown()}}}}, nil
}

const stagingComment = `const fs = require('node:fs');
const branch = process.env.GITHUB_REF_NAME;
const slug = branch.toLowerCase().replace(/^refs\/heads\//, '').replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
const state = JSON.parse(fs.readFileSync('.molecule/staging.json', 'utf8'));
const urls = state.environments?.[slug]?.urls;
if (!urls) return;
function endpoint(value) {
  try {
    const target = new URL(value);
    return ['http:', 'https:'].includes(target.protocol) && !target.username && !target.password && !target.search && !target.hash ? target.href : 'N/A';
  } catch {
    return 'N/A';
  }
}
const { data: prs } = await github.rest.pulls.list({ ...context.repo, head: context.repo.owner + ':' + branch, state: 'open' });
const body = '## Staging Environment\n\n- API: ' + endpoint(urls.api) + '\n- App: ' + endpoint(urls.app);
for (const pr of prs) {
  await github.rest.issues.createComment({ ...context.repo, issue_number: pr.number, body });
}`
