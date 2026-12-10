package conformance

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/modelhosting/cloudrun"
	"github.com/molecule-dev/molecule/go/bonds/modelhosting/koyeb"
	"github.com/molecule-dev/molecule/go/bonds/modelhosting/modal"
	"github.com/molecule-dev/molecule/go/bonds/modelhosting/runpod"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestPublishedModelHostingSecretDefinitions(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_MODEL_HOSTING_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript model hosting providers")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published model hosting providers")
	}
	const reference = `
import {modelHostingCloudRunSecretDefinitions} from '@molecule/api-model-hosting-cloud-run'
import {modelHostingKoyebSecretDefinitions} from '@molecule/api-model-hosting-koyeb'
import {modelHostingModalSecretDefinitions} from '@molecule/api-model-hosting-modal'
import {modelHostingRunPodSecretDefinitions} from '@molecule/api-model-hosting-runpod'
console.log(JSON.stringify({
  'cloud-run':modelHostingCloudRunSecretDefinitions,
  koyeb:modelHostingKoyebSecretDefinitions,
  modal:modelHostingModalSecretDefinitions,
  runpod:modelHostingRunPodSecretDefinitions,
}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", reference)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	if err != nil {
		t.Fatal("could not load the published model hosting definitions")
	}
	var expected map[string][]secrets.Definition
	if err := json.Unmarshal(output, &expected); err != nil {
		t.Fatal("the published model hosting definitions were not valid JSON")
	}
	for _, provider := range []struct {
		name        string
		definitions func() []secrets.Definition
	}{
		{"cloud-run", cloudrun.SecretDefinitions},
		{"koyeb", koyeb.SecretDefinitions},
		{"modal", modal.SecretDefinitions},
		{"runpod", runpod.SecretDefinitions},
	} {
		t.Run(provider.name, func(t *testing.T) {
			if !reflect.DeepEqual(provider.definitions(), expected[provider.name]) {
				t.Fatal("Go definitions differed from the published provider")
			}
		})
	}
}
