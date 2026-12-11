package dockercompose

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"strings"
)

// APIDeploymentOptions describes the files and commands for a Go API image.
// BuilderImage and RuntimeImage must be compatible with Alpine; additional
// package names are passed to apk. BuildCommand writes .molecule/deploy/api
// relative to ModuleDirectory.
type APIDeploymentOptions struct {
	BuilderImage     string
	RuntimeImage     string
	ModuleDirectory  string
	RuntimeDirectory string
	BuildCommand     []string
	RuntimeCommand   []string
	RuntimePaths     []string
	BuildPackages    []string
	RuntimePackages  []string
	Port             int
}

// APIDeploymentArtifacts contains portable project files. The caller owns writing them.
type APIDeploymentArtifacts struct {
	Dockerfile   string `json:"Dockerfile"`
	BuildScript  string `json:".molecule/deploy/build.sh"`
	Dockerignore string `json:".dockerignore"`
}

var dockerImageReference = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9./:_@-]*$`)
var containerPath = regexp.MustCompile(`^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*$`)
var alpinePackage = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]*$`)

const deploymentBinary = ".molecule/deploy/api"

// GenerateAPIDeploymentArtifacts builds a self-contained multi-stage Dockerfile
// and the same build script for callers that deploy outside Docker.
func GenerateAPIDeploymentArtifacts(options APIDeploymentOptions) (APIDeploymentArtifacts, error) {
	if options.BuilderImage == "" {
		options.BuilderImage = imageGo
	}
	if options.RuntimeImage == "" {
		options.RuntimeImage = "alpine:3.22"
	}
	if options.ModuleDirectory == "" {
		options.ModuleDirectory = "."
	}
	if options.RuntimeDirectory == "" {
		options.RuntimeDirectory = "."
	}
	if options.Port == 0 {
		options.Port = 4000
	}
	if len(options.BuildCommand) == 0 {
		options.BuildCommand = []string{"go", "build", "-trimpath", "-buildvcs=false", "-o", deploymentBinary, "."}
	}
	if len(options.RuntimeCommand) == 0 {
		options.RuntimeCommand = []string{"/usr/local/bin/api"}
	}
	if err := validateDeployment(options); err != nil {
		return APIDeploymentArtifacts{}, err
	}
	var dockerfile strings.Builder
	fmt.Fprintf(&dockerfile, "# syntax=docker/dockerfile:1\nFROM %s AS compile\nWORKDIR /src\n", options.BuilderImage)
	writeAPK(&dockerfile, options.BuildPackages)
	module := path.Join("/src", options.ModuleDirectory)
	fmt.Fprintf(&dockerfile, "COPY . .\nWORKDIR %s\n", module)
	script := buildDeploymentScript(options.BuildCommand)
	fmt.Fprintf(&dockerfile, "RUN <<'MOLECULE_GO_BUILD'\n%sMOLECULE_GO_BUILD\n\nFROM %s\n", script, options.RuntimeImage)
	writeAPK(&dockerfile, options.RuntimePackages)
	dockerfile.WriteString("RUN addgroup -S molecule && adduser -S -G molecule molecule && mkdir -p /srv/data && chown molecule:molecule /srv/data\n")
	fmt.Fprintf(&dockerfile, "COPY --from=compile %s\n", jsonArguments([]string{path.Join(module, deploymentBinary), "/usr/local/bin/api"}))
	for _, filename := range options.RuntimePaths {
		fmt.Fprintf(&dockerfile, "COPY --from=compile --chown=molecule:molecule %s\n",
			jsonArguments([]string{path.Join("/src", filename), path.Join("/srv", filename)}))
	}
	fmt.Fprintf(&dockerfile, "WORKDIR %s\nUSER molecule\nENV PORT=%d\nEXPOSE %d\nENTRYPOINT %s\n",
		path.Join("/srv", options.RuntimeDirectory), options.Port, options.Port, jsonArguments(options.RuntimeCommand))
	return APIDeploymentArtifacts{
		Dockerfile: dockerfile.String(), BuildScript: script, Dockerignore: buildIgnore,
	}, nil
}

func validateDeployment(options APIDeploymentOptions) error {
	for _, image := range []string{options.BuilderImage, options.RuntimeImage} {
		if !dockerImageReference.MatchString(image) || strings.Contains(image, "//") {
			return errors.New("staging compose: invalid deployment image reference")
		}
	}
	if !validContainerPath(options.ModuleDirectory) || !validContainerPath(options.RuntimeDirectory) {
		return errors.New("staging compose: deployment directories must be relative project paths")
	}
	for _, filename := range options.RuntimePaths {
		if filename == "." || !validContainerPath(filename) {
			return errors.New("staging compose: runtime outputs must be explicit relative project paths")
		}
	}
	for _, packages := range [][]string{options.BuildPackages, options.RuntimePackages} {
		for _, name := range packages {
			if !alpinePackage.MatchString(name) {
				return errors.New("staging compose: invalid deployment package name")
			}
		}
	}
	for _, command := range [][]string{options.BuildCommand, options.RuntimeCommand} {
		if strings.TrimSpace(command[0]) == "" {
			return errors.New("staging compose: deployment command is empty")
		}
		for _, arg := range command {
			if strings.ContainsAny(arg, "\x00\r\n") {
				return errors.New("staging compose: deployment arguments cannot contain control characters")
			}
		}
	}
	if options.Port < 1 || options.Port > 65535 {
		return errors.New("staging compose: deployment port must be a valid TCP port")
	}
	return nil
}

func validContainerPath(filename string) bool {
	return fs.ValidPath(filename) && containerPath.MatchString(filename)
}

func writeAPK(dockerfile *strings.Builder, packages []string) {
	if len(packages) > 0 {
		dockerfile.WriteString("RUN apk add --no-cache " + strings.Join(packages, " ") + "\n")
	}
}

func jsonArguments(values []string) string {
	encoded, _ := json.Marshal(values)
	return string(encoded)
}

func buildDeploymentScript(command []string) string {
	var script strings.Builder
	script.WriteString("#!/bin/sh\nset -eu\ntest -f go.mod\n: \"${CGO_ENABLED:=0}\" \"${GOWORK:=off}\"\nexport CGO_ENABLED GOWORK\nmkdir -p .molecule/deploy\ngo mod download\nexec")
	for _, arg := range command {
		script.WriteString(" '" + strings.ReplaceAll(arg, "'", "'\\''") + "'")
	}
	script.WriteByte('\n')
	return script.String()
}
