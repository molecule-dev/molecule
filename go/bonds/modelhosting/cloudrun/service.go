package cloudrun

import (
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

const managedLabel = "molecule-model-hosting"

var gpuRegions = []string{"asia-southeast1", "asia-south1", "europe-west1", "europe-west4", "us-central1", "us-east4"}
var secretRef = regexp.MustCompile(`^((?:projects/[a-z0-9-]+/secrets/)?[A-Za-z0-9_-]{1,255}):(latest|[1-9][0-9]*)$`)

type service struct {
	Name               string            `json:"name,omitempty"`
	URI                string            `json:"uri,omitempty"`
	Labels             map[string]string `json:"labels,omitempty"`
	Ingress            string            `json:"ingress,omitempty"`
	InvokerIAMDisabled bool              `json:"invokerIamDisabled"`
	Template           revision          `json:"template"`
	CreateTime         string            `json:"createTime,omitempty"`
	Reconciling        bool              `json:"reconciling,omitempty"`
	TerminalCondition  struct {
		State string `json:"state"`
	} `json:"terminalCondition"`
}

type revision struct {
	Containers     []container       `json:"containers,omitempty"`
	Scaling        scaling           `json:"scaling"`
	Concurrency    int               `json:"maxInstanceRequestConcurrency,omitempty"`
	ServiceAccount string            `json:"serviceAccount,omitempty"`
	NodeSelector   map[string]string `json:"nodeSelector,omitempty"`
	GPUZonalOff    bool              `json:"gpuZonalRedundancyDisabled,omitempty"`
}

type scaling struct {
	Min int `json:"minInstanceCount"`
	Max int `json:"maxInstanceCount"`
}

type container struct {
	Image        string         `json:"image"`
	Ports        []port         `json:"ports,omitempty"`
	Command      []string       `json:"command,omitempty"`
	Args         []string       `json:"args,omitempty"`
	Env          []variable     `json:"env,omitempty"`
	Resources    resources      `json:"resources"`
	StartupProbe map[string]any `json:"startupProbe,omitempty"`
}

type port struct {
	Number int `json:"containerPort"`
}

type resources struct {
	Limits          map[string]string `json:"limits"`
	CPUIdle         bool              `json:"cpuIdle"`
	StartupCPUBoost bool              `json:"startupCpuBoost"`
}

type variable struct {
	Name        string        `json:"name"`
	Value       string        `json:"value,omitempty"`
	ValueSource *secretSource `json:"valueSource,omitempty"`
}

type secretSource struct {
	Secret struct {
		Name    string `json:"secret"`
		Version string `json:"version"`
	} `json:"secretKeyRef"`
}

func buildService(spec modelhosting.Spec, region, account string) (service, error) {
	gpu := spec.Accelerator.Kind == modelhosting.GPU
	if gpu && (!slices.Contains(gpuRegions, region) || spec.Accelerator.MinVRAMGB > 24 ||
		(spec.Accelerator.Model != "" && spec.Accelerator.Model != "nvidia-l4")) {
		return service{}, modelhosting.ErrUnsupported
	}
	cpu, memory := spec.CPU, spec.MemoryMB
	if cpu == 0 {
		cpu = 2
	}
	if memory == 0 {
		memory = 4096
	}
	cpu, memory = max(1, cpu), max(512, memory)
	if gpu {
		cpu, memory = max(4, cpu), max(16384, memory)
	}
	image := container{
		Image: spec.Image,
		Ports: []port{{Number: spec.Port}},
		Resources: resources{
			Limits:  map[string]string{"cpu": strconv.FormatFloat(cpu, 'f', -1, 64), "memory": strconv.FormatInt(memory, 10) + "Mi"},
			CPUIdle: !gpu, StartupCPUBoost: true,
		},
		StartupProbe: map[string]any{"httpGet": map[string]any{"path": spec.HealthPath, "port": spec.Port},
			"periodSeconds": 10, "timeoutSeconds": 5, "failureThreshold": 24},
	}
	if len(spec.Command) != 0 {
		image.Command, image.Args = spec.Command[:1], spec.Command[1:]
	}
	for _, key := range slices.Sorted(maps.Keys(spec.Env)) {
		image.Env = append(image.Env, variable{Name: key, Value: spec.Env[key]})
	}
	for _, key := range slices.Sorted(maps.Keys(spec.SecretEnv)) {
		field := secretRef.FindStringSubmatch(spec.SecretEnv[key])
		if field == nil {
			return service{}, modelhosting.ErrSpec
		}
		source := &secretSource{}
		source.Secret.Name, source.Secret.Version = field[1], field[2]
		image.Env = append(image.Env, variable{Name: key, ValueSource: source})
	}
	template := revision{Containers: []container{image}, Scaling: scaling{spec.Scaling.MinInstances, spec.Scaling.MaxInstances},
		Concurrency: spec.Scaling.Concurrency, ServiceAccount: account}
	if gpu {
		image.Resources.Limits["nvidia.com/gpu"] = "1"
		template.NodeSelector, template.GPUZonalOff = map[string]string{"accelerator": "nvidia-l4"}, true
	}
	return service{Labels: map[string]string{"managed-by": managedLabel}, Ingress: "INGRESS_TRAFFIC_ALL", InvokerIAMDisabled: spec.Access == modelhosting.Public, Template: template}, nil
}

func toEndpoint(input service) modelhosting.Endpoint {
	status := modelhosting.Deploying
	var failure string
	if input.TerminalCondition.State == "CONDITION_FAILED" {
		status, failure = modelhosting.Failed, "Cloud Run reported a failed terminal condition"
	} else if !input.Reconciling && input.TerminalCondition.State == "CONDITION_SUCCEEDED" {
		status = modelhosting.Ready
	}
	parts := strings.Split(input.Name, "/")
	var region string
	if len(parts) == 6 {
		region = parts[3]
	}
	accel := modelhosting.Accelerator{Kind: modelhosting.CPU}
	if model := input.Template.NodeSelector["accelerator"]; model != "" && len(input.Template.Containers) > 0 &&
		input.Template.Containers[0].Resources.Limits["nvidia.com/gpu"] == "1" {
		accel = modelhosting.Accelerator{Kind: modelhosting.GPU, MinVRAMGB: 24, Model: model}
	}
	return modelhosting.Endpoint{ID: input.Name, Name: parts[len(parts)-1], Provider: "cloud-run", URL: input.URI, Status: status,
		Region: region, Accelerator: accel, Scaling: modelhosting.Scaling{MinInstances: input.Template.Scaling.Min,
			MaxInstances: max(1, input.Template.Scaling.Max), Concurrency: input.Template.Concurrency}, CreatedAt: input.CreateTime, Error: failure}
}
