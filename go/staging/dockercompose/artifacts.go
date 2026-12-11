// Package dockercompose stages Go projects in private loopback Compose projects.
package dockercompose

import (
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"

	"github.com/molecule-dev/molecule/go/core/staging"
	"github.com/molecule-dev/molecule/go/utilities/stagingstate"
)

const imageGo = "golang:1.26.11-alpine"
const imageNode = "node:22.23.4-alpine"
const imageNginx = "nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236"

const buildIgnore = `**/.git
**/.env*
**/.keys
**/node_modules
**/.npmrc
**/.mlcl-build
**/.molecule
**/*.sqlite*
**/data
`

const apiCompile = `FROM ` + imageGo + ` AS compile
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false -o /out/api .
`

const apiDockerfile = apiCompile + `FROM alpine:3.22
RUN addgroup -S molecule && adduser -S -G molecule molecule && mkdir -p /srv/data && chown molecule:molecule /srv/data
COPY --from=compile /out/api /usr/local/bin/api
WORKDIR /srv
USER molecule
EXPOSE 4000
ENTRYPOINT ["/usr/local/bin/api"]
`

const appCompile = `FROM ` + imageNode + ` AS compile
WORKDIR /src
RUN apk add --no-cache ca-certificates python3 make g++
COPY package.json package-lock.json ./
COPY app/package.json ./app/package.json
RUN npm ci
COPY app/ ./app/
ARG VITE_API_URL=/api
ENV VITE_API_URL=${VITE_API_URL}
`

const appRuntime = `RUN npm run build --workspace=app
FROM ` + imageNginx + `
COPY --from=compile /src/app/dist /usr/share/nginx/html
COPY --from=staging nginx.conf /etc/nginx/conf.d/default.conf
`

const nginx = `server {
  listen 80;
  root /usr/share/nginx/html;
  index index.html;
  location /api/ {
    proxy_pass http://api:4000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
  }
  location ~ ^/(assets|_app/immutable)/ {
    add_header Cache-Control "public, max-age=31536000, immutable";
    try_files $uri =404;
  }
  location / {
    add_header Cache-Control "no-cache";
    try_files $uri $uri/ /index.html;
  }
}
`

var safeSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
var environmentKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

type Layout struct {
	APIContext string
	Frontend   bool
	// FrontendBuildKeys names Vite variables that may be included in browser assets.
	FrontendBuildKeys []string
	offlineEmbeddings *offlineEmbeddings
	managedPGlite     bool
}

type Artifacts struct {
	Compose []byte
	Files   map[string]string
}

// GenerateAPIDockerfile returns the non-root Go backend deployment image definition.
func GenerateAPIDockerfile() string { return apiDockerfile }

// GenerateAppDockerfile exposes only explicitly named public Vite build arguments.
func GenerateAppDockerfile(keys ...string) (string, error) {
	var arguments strings.Builder
	for _, key := range slices.Compact(slices.Sorted(slices.Values(keys))) {
		if key == "VITE_API_URL" {
			continue
		}
		if !strings.HasPrefix(key, "VITE_") || !environmentKey.MatchString(key) {
			return "", errors.New("staging compose: frontend build arguments must be Vite variables")
		}
		fmt.Fprintf(&arguments, "ARG %s\nENV %s=${%s}\n", key, key, key)
	}
	return appCompile + arguments.String() + appRuntime, nil
}

// GenerateNginxConfig returns the frontend routing and caching configuration.
func GenerateNginxConfig() string { return nginx }

type build struct {
	Context            string            `yaml:"context"`
	Dockerfile         string            `yaml:"dockerfile"`
	Args               map[string]string `yaml:"args,omitempty"`
	AdditionalContexts map[string]string `yaml:"additional_contexts,omitempty"`
}

type envFile struct {
	Path     string `yaml:"path"`
	Required bool   `yaml:"required"`
}

type healthcheck struct {
	Test     []string `yaml:"test"`
	Interval string   `yaml:"interval"`
	Timeout  string   `yaml:"timeout"`
	Retries  int      `yaml:"retries"`
}

type bindMount struct {
	Type     string    `yaml:"type"`
	Source   string    `yaml:"source"`
	Target   string    `yaml:"target"`
	ReadOnly bool      `yaml:"read_only"`
	Bind     bindFlags `yaml:"bind"`
}

type bindFlags struct {
	CreateHostPath bool `yaml:"create_host_path"`
}

type service struct {
	Image       string                       `yaml:"image,omitempty"`
	Build       *build                       `yaml:"build,omitempty"`
	Ports       []string                     `yaml:"ports,omitempty"`
	EnvFile     []envFile                    `yaml:"env_file,omitempty"`
	Environment map[string]string            `yaml:"environment,omitempty"`
	Depends     map[string]map[string]string `yaml:"depends_on,omitempty"`
	Volumes     []any                        `yaml:"volumes,omitempty"`
	Health      healthcheck                  `yaml:"healthcheck"`
}

type composeFile struct {
	Services map[string]service  `yaml:"services"`
	Volumes  map[string]struct{} `yaml:"volumes,omitempty"`
}

func headerValue(value string) string {
	return strings.NewReplacer("\n", " ", "\r", " ", "\x00", " ").Replace(value)
}

func bind(port, target int) string { return fmt.Sprintf("127.0.0.1:%d:%d", port, target) }

func escapeCompose(text string) string { return strings.ReplaceAll(text, "$", "$$") }

func health(command ...string) healthcheck {
	return healthcheck{Test: append([]string{"CMD"}, command...), Interval: "5s", Timeout: "4s", Retries: 12}
}

func Generate(environment staging.Environment, ports stagingstate.Ports, layout Layout, overrides []string) (Artifacts, error) {
	if !safeSlug.MatchString(environment.Slug) || layout.APIContext != "." && layout.APIContext != "api" {
		return Artifacts{}, errors.New("staging compose: invalid slug or Go project layout")
	}
	for _, port := range []int{ports.API, ports.App, ports.DB} {
		if port < 1 || port > 65535 {
			return Artifacts{}, errors.New("staging compose: invalid host port")
		}
	}
	if ports.API == ports.App || ports.API == ports.DB || ports.App == ports.DB {
		return Artifacts{}, errors.New("staging compose: host ports must be distinct")
	}
	slug := environment.Slug
	artifacts := "./" + slug
	privateEnv := artifacts + "/.env.private"
	database := databaseName(slug)
	apiEnv := map[string]string{"HOST": "0.0.0.0", "PORT": "4000", "STAGING_SLUG": slug, "STAGING_BRANCH": escapeCompose(headerValue(environment.Branch)),
		"CORS_ORIGINS":  "http://127.0.0.1:" + strconv.Itoa(ports.App) + ",http://localhost:" + strconv.Itoa(ports.App),
		"DATABASE_PATH": "/srv/data/go-app.sqlite", "SQLITE_PATH": "/srv/data/go-app.sqlite"}
	for _, key := range overrides {
		if !environmentKey.MatchString(key) {
			return Artifacts{}, errors.New("staging compose: invalid environment variable name")
		}
		if key == "HOST" || key == "PORT" {
			continue
		}
		apiEnv[key] = "${" + key + "}"
	}
	// Local staging credentials are loaded from a private env file at runtime.
	// Compose build contexts and committed configuration carry no values.
	envFiles := []envFile{{"../../.env", false}}
	if layout.APIContext == "api" {
		envFiles = append(envFiles, envFile{"../../api/.env", false})
	}
	envFiles = append(envFiles, envFile{"../../.env.staging", false}, envFile{privateEnv, true})
	api := service{Build: &build{Context: path.Join("../..", layout.APIContext)},
		Ports: []string{bind(ports.API, 4000)}, EnvFile: envFiles,
		Environment: apiEnv, Depends: map[string]map[string]string{"db": {"condition": "service_healthy"}}, Volumes: []any{"api-data:/srv/data"},
		Health: health("wget", "-Y", "off", "-qO", "/dev/null", "http://127.0.0.1:4000/health/ready")}
	if layout.APIContext == "." {
		api.Build.Dockerfile = path.Join(".molecule/staging", slug, "Dockerfile.api")
	} else {
		api.Build.Dockerfile = path.Join("../.molecule/staging", slug, "Dockerfile.api")
	}
	db := service{Image: "pgvector/pgvector:pg16", Ports: []string{bind(ports.DB, 5432)}, EnvFile: []envFile{{artifacts + "/.env.database", true}},
		Environment: map[string]string{"POSTGRES_USER": "go_stage", "POSTGRES_DB": database}, Volumes: []any{"db-data:/var/lib/postgresql/data"},
		Health: health("pg_isready", "-U", "go_stage", "-d", database)}
	files := map[string]string{"Dockerfile.api": GenerateAPIDockerfile(), "Dockerfile.api.dockerignore": buildIgnore}
	if offline := layout.offlineEmbeddings; offline != nil {
		configureOfflineImage(&api, offline)
		files["Dockerfile.api"] = offlineAPIDockerfile
	}
	if layout.managedPGlite {
		files["Dockerfile.api"] = configurePGliteImage(&api, layout.offlineEmbeddings != nil)
	}
	definition := composeFile{Services: map[string]service{"api": api, "db": db}, Volumes: map[string]struct{}{"api-data": {}, "db-data": {}}}
	if layout.Frontend {
		frontend, err := GenerateAppDockerfile(layout.FrontendBuildKeys...)
		if err != nil {
			return Artifacts{}, err
		}
		args := make(map[string]string, len(layout.FrontendBuildKeys))
		for _, key := range layout.FrontendBuildKeys {
			args[key] = "${" + key + "}"
		}
		definition.Services["app"] = service{Build: &build{Context: "../..", Dockerfile: path.Join(".molecule/staging", slug, "Dockerfile.app"),
			Args: args, AdditionalContexts: map[string]string{"staging": artifacts + "/web"}}, Ports: []string{bind(ports.App, 80)},
			Depends: map[string]map[string]string{"api": {"condition": "service_healthy"}}, Health: health("wget", "-Y", "off", "-qO", "/dev/null", "http://127.0.0.1:80/")}
		files["Dockerfile.app"], files["Dockerfile.app.dockerignore"], files["web/nginx.conf"] = frontend, buildIgnore, GenerateNginxConfig()
	}
	data, err := yaml.Marshal(definition)
	if err != nil {
		return Artifacts{}, err
	}
	// Leave the branch comment human-readable while making it one line.
	header := fmt.Sprintf("# Generated Molecule Go staging environment\n# Branch: %s\n# Slug: %s\n# Created: %s\n", headerValue(environment.Branch), slug, headerValue(environment.CreatedAt))
	return Artifacts{Compose: append([]byte(header), data...), Files: files}, nil
}

func databaseName(slug string) string { return "go-stage-" + slug[:min(50, len(slug))] }

func metadataPort(metadata map[string]json.RawMessage, name string) (int, error) {
	if raw, ok := metadata[name]; ok {
		var result int
		if err := json.Unmarshal(raw, &result); err != nil || result < 1 || result > 65535 {
			return 0, errors.New("staging compose: invalid port metadata")
		}
		return result, nil
	}
	return 0, nil
}
