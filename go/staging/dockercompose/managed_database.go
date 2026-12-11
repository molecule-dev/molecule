package dockercompose

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const pgliteWorkerDir = "/srv/pglite-runtime"
const pgliteDataDir = "/srv/data/go-pglite"

const managedAPICompile = `FROM ` + imageGo + ` AS compile
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=0 go build -trimpath -buildvcs=false -o /out/api .
`

const pgliteBuildStage = `FROM ` + offlineNodeImage + ` AS pglite-worker
WORKDIR /worker
COPY pglite-runtime/package.json pglite-runtime/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
`

const pgliteRuntimeCopy = "COPY --from=pglite-worker /worker/ " + pgliteWorkerDir + "/\n"

const nodeAPIRuntimeStart = `FROM ` + offlineNodeImage + `
RUN install -d -m 0755 -o 100 -g 101 /srv/data
COPY --from=compile /out/api /usr/local/bin/api
`

const nodeAPIRuntimeEnd = `WORKDIR /srv
USER 100:101
EXPOSE 4000
ENTRYPOINT ["/usr/local/bin/api"]
`

func configurePGliteImage(api *service, offline bool) string {
	api.Environment["PGLITE_NODE_DIR"] = pgliteWorkerDir
	api.Environment["PGLITE_DATA_DIR"] = pgliteDataDir
	api.Health = nodeAPIHealth()
	build, copies := pgliteBuildStage, pgliteRuntimeCopy
	if offline {
		build += offlineEmbeddingStage
		copies += offlineEmbeddingCopy
	}
	return managedAPICompile + build + nodeAPIRuntimeStart + copies + nodeAPIRuntimeEnd
}

func nodeAPIHealth() healthcheck {
	return health("node", "-e", "fetch('http://127.0.0.1:4000/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))")
}

func detectManagedPGlite(root *os.Root, apiContext string, injected []string) (bool, error) {
	for _, dependency := range injected {
		if dependency != "@molecule/api-database-pglite" {
			continue
		}
		worker := filepath.Join(apiContext, "pglite-runtime")
		directory, err := root.Lstat(worker)
		if err != nil || !directory.IsDir() {
			return false, errors.New("staging compose: the generated PGlite runtime directory is missing")
		}
		var manifest struct {
			Dependencies map[string]string
		}
		var lock struct {
			LockfileVersion int
			Packages        map[string]struct {
				Version, Integrity, Resolved string
			}
		}
		if readWorkerJSON(root, filepath.Join(worker, "package.json"), &manifest) != nil ||
			readWorkerJSON(root, filepath.Join(worker, "package-lock.json"), &lock) != nil || lock.LockfileVersion != 3 {
			return false, errors.New("staging compose: PGlite requires the generated package manifest and lockfile")
		}
		for name, pin := range map[string]string{"@electric-sql/pglite": "0.5.11", "@electric-sql/pglite-socket": "0.2.14"} {
			locked := lock.Packages["node_modules/"+name]
			if manifest.Dependencies[name] != pin || locked.Version != pin || locked.Integrity == "" ||
				!strings.HasPrefix(locked.Resolved, "https://registry.npmjs.org/") {
				return false, errors.New("staging compose: PGlite requires the pinned generated Node runtime")
			}
		}
		return true, nil
	}
	return false, nil
}

func stagedGoPackages(root *os.Root, apiContext string) ([]string, error) {
	var state struct{ Injected []string }
	err := readWorkerJSON(root, filepath.Join(apiContext, "molecule.go.json"), &state)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, errors.New("staging compose: invalid Go API project state")
	}
	return state.Injected, nil
}
