package dockercompose

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const offlineNodeImage = "node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d"
const offlineWorkerDir = "/srv/embeddings-worker"
const offlineModelRoot = "/srv/models"

const offlineAPIDockerfile = apiCompile + `FROM ` + offlineNodeImage + ` AS embedding-worker
WORKDIR /worker
COPY embeddings-worker/package.json embeddings-worker/package-lock.json embeddings-worker/models.lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
FROM ` + offlineNodeImage + `
RUN install -d -m 0755 -o 100 -g 101 /srv/data
COPY --from=compile /out/api /usr/local/bin/api
COPY --from=embedding-worker /worker/ ` + offlineWorkerDir + `/
WORKDIR /srv
USER 100:101
EXPOSE 4000
ENTRYPOINT ["/usr/local/bin/api"]
`

type offlineEmbeddings struct {
	kind, repository, setting string
	directory                 string
}

func configureOfflineImage(api *service, offline *offlineEmbeddings) {
	api.Environment[offline.setting] = offlineModelRoot
	api.Environment["MOLECULE_EMBEDDINGS_NODE_DIR"] = offlineWorkerDir
	api.Volumes = append(api.Volumes, bindMount{Type: "bind", Source: escapeCompose(offline.directory),
		Target: path.Join(offlineModelRoot, offline.repository), ReadOnly: true})
	api.Health = health("node", "-e", "fetch('http://127.0.0.1:4000/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))")
}

var offlineProviders = map[string]offlineEmbeddings{
	"@molecule/api-ai-embeddings-local":          {kind: "local", repository: "Xenova/bge-small-en-v1.5", setting: "MOL_EMBEDDINGS_LOCAL_MODEL_PATH"},
	"@molecule/api-ai-embeddings-embeddinggemma": {kind: "embeddinggemma", repository: "onnx-community/embeddinggemma-2-ONNX", setting: "MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL_PATH"},
}

var errOfflineLayout = errors.New("staging compose: offline embeddings require an intact API worker and verified external model files")

func detectOfflineEmbeddings(ctx context.Context, root *os.Root, project, apiContext string, overrides map[string]string) (*offlineEmbeddings, error) {
	var state struct{ Injected []string }
	err := readWorkerJSON(root, filepath.Join(apiContext, "molecule.go.json"), &state)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, errors.New("staging compose: invalid Go API project state")
	}
	var profile offlineEmbeddings
	for _, dependency := range state.Injected {
		if selected, found := offlineProviders[dependency]; found {
			if profile.kind != "" {
				return nil, errors.New("staging compose: select one offline embeddings provider")
			}
			profile = selected
		}
	}
	if profile.kind == "" {
		return nil, nil
	}
	modelRoot := overrides[profile.setting]
	if modelRoot == "" {
		modelRoot = os.Getenv(profile.setting)
	}
	if !filepath.IsAbs(modelRoot) || strings.ContainsAny(modelRoot, "\x00\r\n") {
		return nil, errors.New("staging compose: set " + profile.setting + " to an absolute offline model root")
	}
	actualProject, err := filepath.EvalSymlinks(project)
	if err != nil {
		return nil, errOfflineLayout
	}
	modelRoot, err = filepath.EvalSymlinks(modelRoot)
	if err != nil {
		return nil, errOfflineLayout
	}
	profile.directory, err = filepath.EvalSymlinks(filepath.Join(modelRoot, filepath.FromSlash(profile.repository)))
	if err != nil || !containsDirectory(modelRoot, profile.directory) ||
		containsDirectory(actualProject, profile.directory) || containsDirectory(profile.directory, actualProject) {
		return nil, errOfflineLayout
	}
	worker := filepath.Join(apiContext, "embeddings-worker")
	if err := verifyOfflineModel(ctx, root, worker, profile); err != nil {
		return nil, err
	}
	return &profile, nil
}

func containsDirectory(parent, child string) bool {
	relative, err := filepath.Rel(parent, child)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

func readWorkerJSON(root *os.Root, name string, target any) error {
	info, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return errOfflineLayout
	}
	file, err := root.Open(name)
	if err != nil {
		return err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 1<<20+1))
	if err != nil || len(data) > 1<<20 {
		return errOfflineLayout
	}
	return json.Unmarshal(data, target)
}

func verifyOfflineModel(ctx context.Context, root *os.Root, worker string, profile offlineEmbeddings) error {
	directory, err := root.Lstat(worker)
	if err != nil || !directory.IsDir() {
		return errOfflineLayout
	}
	for _, manifest := range []string{"package.json", "package-lock.json"} {
		var manifestJSON map[string]json.RawMessage
		if err := readWorkerJSON(root, filepath.Join(worker, manifest), &manifestJSON); err != nil || len(manifestJSON) == 0 {
			return errOfflineLayout
		}
	}
	type artifact struct {
		Size   int64
		SHA256 string
	}
	var lock struct {
		SchemaVersion int
		Models        map[string]struct {
			Repository string
			Files      map[string]artifact
		}
	}
	if err := readWorkerJSON(root, filepath.Join(worker, "models.lock.json"), &lock); err != nil || lock.SchemaVersion != 1 {
		return errOfflineLayout
	}
	model := lock.Models[profile.kind]
	if model.Repository != profile.repository || len(model.Files) == 0 {
		return errOfflineLayout
	}
	files, err := os.OpenRoot(profile.directory)
	if err != nil {
		return errOfflineLayout
	}
	defer files.Close()
	verified := 0
	err = fs.WalkDir(files.FS(), ".", func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return errOfflineLayout
		}
		if err := ctx.Err(); err != nil || entry.IsDir() {
			return err
		}
		listed, found := model.Files[name]
		if !found || !entry.Type().IsRegular() || listed.Size <= 0 || listed.Size >= 1<<40 ||
			!matchesArtifact(ctx, files, filepath.FromSlash(name), listed.Size, listed.SHA256) {
			return errOfflineLayout
		}
		verified++
		return nil
	})
	if err := ctx.Err(); err != nil {
		return err
	}
	if err != nil || verified != len(model.Files) {
		return errOfflineLayout
	}
	return nil
}

type canceledReader struct {
	context.Context
	io.Reader
}

func (reader canceledReader) Read(data []byte) (int, error) {
	if err := reader.Err(); err != nil {
		return 0, err
	}
	return reader.Reader.Read(data)
}

func matchesArtifact(ctx context.Context, root *os.Root, name string, size int64, expected string) bool {
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() != size {
		return false
	}
	file, err := root.Open(name)
	if err != nil {
		return false
	}
	defer file.Close()
	digest := sha256.New()
	read, err := io.Copy(digest, io.LimitReader(canceledReader{ctx, file}, size+1))
	return err == nil && read == size && hex.EncodeToString(digest.Sum(nil)) == expected
}
