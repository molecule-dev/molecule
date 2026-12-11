package githubactions

import "path"

func Checkout() Step {
	return Step{Name: "Checkout code", Uses: "actions/checkout@v4", With: map[string]any{"persist-credentials": false}}
}

func SetupGo(modDir string) Step {
	return Step{Name: "Set up Go", Uses: "actions/setup-go@v5", With: map[string]any{
		"go-version-file": path.Join(modDir, "go.mod"), "cache-dependency-path": path.Join(modDir, "go.sum"),
	}}
}

func SetupNode(version, lockfile string) Step {
	if version == "" {
		version = "22"
	}
	configuration := map[string]any{"node-version": version, "cache": "npm"}
	if lockfile != "" {
		configuration["cache-dependency-path"] = lockfile
	}
	return Step{Name: "Set up Node.js", Uses: "actions/setup-node@v4", With: configuration}
}

func StageUp(driver string) Step {
	if driver == "" {
		driver = "docker-compose"
	}
	return Step{Name: "Deploy staging environment", Run: `npx --no-install mlcl stage up --branch "$MOLECULE_STAGE_BRANCH" --driver "$MOLECULE_STAGE_DRIVER"`,
		Env: map[string]string{"MOLECULE_STAGE_BRANCH": "${{ github.ref_name }}", "MOLECULE_STAGE_DRIVER": driver}}
}

func StageDown() Step {
	keepGoing := true
	return Step{Name: "Tear down staging environment", Run: `npx --no-install mlcl stage down --branch "$MOLECULE_STAGE_BRANCH" --force`, ContinueOnError: &keepGoing,
		Env: map[string]string{"MOLECULE_STAGE_BRANCH": "${{ github.head_ref || github.event.ref }}"}}
}

type ProjectOptions struct {
	ModuleDirectory   string
	FrontendDirectory string
	PostgreSQL        bool
	Redis             bool
	Browser           bool
}

// ProjectCI checks the Go module and can exercise a scaffold's real Chromium application.
func ProjectCI(options ProjectOptions) Workflow {
	goDir := options.ModuleDirectory
	job := Job{RunsOn: "ubuntu-latest", Steps: []Step{
		Checkout(), SetupGo(goDir),
		{Name: "Verify Go dependencies", Run: "go mod tidy -diff", WorkingDirectory: goDir},
		{Name: "Check Go packages", Run: "go vet ./...", WorkingDirectory: goDir},
		{Name: "Run Go race tests", Run: "go test -race -count=1 ./...", WorkingDirectory: goDir},
	}}
	job.Env, job.Services = make(map[string]string), make(map[string]Service)
	if options.PostgreSQL {
		job.Services["postgres"] = Service{Image: "pgvector/pgvector:pg16", Ports: []string{"5432:5432"},
			Env:     map[string]string{"POSTGRES_USER": "go_ci", "POSTGRES_PASSWORD": "go_ci_local", "POSTGRES_DB": "go-ci-db"},
			Options: "--health-cmd pg_isready --health-interval 5s --health-timeout 5s --health-retries 10"}
		job.Env["DATABASE_URL"] = "postgres://go_ci:go_ci_local@127.0.0.1:5432/go-ci-db?sslmode=disable"
		job.Env["MOLECULE_TEST_POSTGRESQL_URL"] = job.Env["DATABASE_URL"]
	}
	if options.Redis {
		job.Services["redis"] = Service{Image: "redis:7-alpine", Ports: []string{"6379:6379"},
			Options: `--health-cmd "redis-cli ping" --health-interval 5s --health-timeout 5s --health-retries 10`}
		job.Env["REDIS_URL"] = "redis://127.0.0.1:6379"
	}
	if options.Browser {
		frontend := options.FrontendDirectory
		job.Steps = append(job.Steps, SetupNode("22", path.Join(frontend, "package-lock.json")),
			Step{Name: "Install frontend dependencies", Run: "npm ci", WorkingDirectory: frontend},
			Step{Name: "Install Playwright Chromium", Run: "npx --no-install playwright install --with-deps chromium", WorkingDirectory: frontend},
			Step{Name: "Run live browser E2E", Run: "npm run test:e2e", WorkingDirectory: frontend})
	}
	return Workflow{Name: "CI", On: Trigger{Push: &Filters{Branches: []string{"main"}}, PullRequest: &Filters{Branches: []string{"main"}}},
		Permissions: map[string]string{"contents": "read"}, Jobs: map[string]Job{"go-backend": job}}
}
