package modal

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

type gpuModel struct {
	id     string
	memory float64
}

var accelerators = []gpuModel{{"T4", 16}, {"L4", 24}, {"A10", 24}, {"A100-40GB", 40}, {"L40S", 48}, {"A100-80GB", 80}, {"H100", 80}, {"H200", 141}, {"B200", 180}}

var regionID = regexp.MustCompile(`^[a-z]+-[a-z]+-?[0-9]*$`)
var secretName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)
var pythonVersion = regexp.MustCompile(`^3\.[0-9]{1,2}(\.[0-9]{1,2})?$`)

func gpuFor(accelerator modelhosting.Accelerator) (string, error) {
	if accelerator.Kind == modelhosting.CPU {
		return "", nil
	}
	index := slices.IndexFunc(accelerators, func(candidate gpuModel) bool {
		return candidate.memory >= accelerator.MinVRAMGB && (accelerator.Model == "" || accelerator.Model == candidate.id)
	})
	if index < 0 {
		return "", modelhosting.ErrUnsupported
	}
	return accelerators[index].id, nil
}

// Values printed here contain strings, arrays, and string-to-string maps only.
// Their JSON representations are valid Python literals.
func literal(value any) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func appSource(spec modelhosting.Spec, cfg Config) (string, error) {
	if len(spec.Command) == 0 || spec.Command[0] == "" || len(spec.Command) > 256 || len(spec.Env)+len(spec.SecretEnv) > 128 ||
		spec.Region != "" && spec.Region != "us" && spec.Region != "eu" && !regionID.MatchString(spec.Region) {
		return "", modelhosting.ErrSpec
	}
	for _, value := range spec.Command {
		if len(value) > 4096 || !utf8.ValidString(value) || strings.ContainsRune(value, 0) {
			return "", modelhosting.ErrSpec
		}
	}
	gpu, err := gpuFor(spec.Accelerator)
	if err != nil {
		return "", err
	}
	image := "modal.Image.from_registry(" + literal(spec.Image)
	if cfg.AddPython != "" {
		image += ", add_python=" + literal(cfg.AddPython)
	}
	image += ")"
	if len(spec.Env) > 0 {
		image += ".env(" + literal(spec.Env) + ")"
	}
	arguments := []string{"image=image", "min_containers=" + strconv.Itoa(spec.Scaling.MinInstances), "max_containers=" + strconv.Itoa(spec.Scaling.MaxInstances),
		"scaledown_window=" + strconv.Itoa(spec.Scaling.IdleTimeoutSeconds), "timeout=86400"}
	if gpu != "" {
		arguments = append(arguments, "gpu="+literal(gpu))
	}
	if spec.CPU > 0 {
		arguments = append(arguments, "cpu="+strconv.FormatFloat(spec.CPU, 'f', -1, 64))
	}
	if spec.MemoryMB > 0 {
		arguments = append(arguments, "memory="+strconv.FormatInt(spec.MemoryMB, 10))
	}
	if spec.Region != "" {
		arguments = append(arguments, "region="+literal(spec.Region))
	}
	if len(spec.SecretEnv) > 0 {
		keysBySecret := make(map[string][]string)
		for _, key := range slices.Sorted(maps.Keys(spec.SecretEnv)) {
			secret, ok := strings.CutPrefix(spec.SecretEnv[key], "modal:")
			if !ok || !secretName.MatchString(secret) {
				return "", modelhosting.ErrSpec
			}
			keysBySecret[secret] = append(keysBySecret[secret], key)
		}
		var modalSecrets []string
		for _, secret := range slices.Sorted(maps.Keys(keysBySecret)) {
			modalSecrets = append(modalSecrets, "modal.Secret.from_name("+literal(secret)+", required_keys="+literal(keysBySecret[secret])+")")
		}
		arguments = append(arguments, "secrets=["+strings.Join(modalSecrets, ", ")+"]")
	}
	var content strings.Builder
	fmt.Fprintf(&content, "import subprocess\nimport modal\n\nimage = %s\napp = modal.App(%s)\n\n@app.function(%s)\n", image, literal(spec.Name), strings.Join(arguments, ", "))
	if spec.Scaling.Concurrency > 0 {
		fmt.Fprintf(&content, "@modal.concurrent(max_inputs=%d)\n", spec.Scaling.Concurrency)
	}
	private := "False"
	if spec.Access == modelhosting.Private {
		private = "True"
	}
	fmt.Fprintf(&content, "@modal.web_server(%d, startup_timeout=%d, label=%s, requires_proxy_auth=%s)\ndef serve():\n    subprocess.Popen(%s)\n",
		spec.Port, cfg.StartupTimeoutSeconds, literal(spec.Name), private, literal(spec.Command))
	return content.String(), nil
}
