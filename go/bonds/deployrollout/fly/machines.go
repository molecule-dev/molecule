// Package fly adapts Fly Machines to the rolling-deployment contract.
package fly

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

const maxListBytes = 32 << 20

var (
	machineID = regexp.MustCompile(`^[a-f0-9]{14}$`)
	appName   = regexp.MustCompile(`^[a-z][a-z0-9-]{0,61}[a-z0-9]$|^[a-z]$`)
	duration  = regexp.MustCompile(`^([0-9]+(ms|s|m|h))+$`)
	errOutput = errors.New("invalid Fly machine list output")
)

type Machine struct {
	deployrollout.Instance
	State       string
	ImageRef    string
	Version     string
	GracePeriod time.Duration
}

type Target struct {
	IDs             []string
	ImageRef        string
	MachineVersions map[string]string
}

type Runner func(context.Context, []string) ([]byte, error)

type Options struct {
	App string
	Run Runner
}

type outputBuffer struct {
	bytes.Buffer
}

func (b *outputBuffer) Write(p []byte) (int, error) {
	if len(p) > maxListBytes-b.Len() {
		return 0, errOutput
	}
	return b.Buffer.Write(p)
}

// Flyctl invokes a local CLI with separate arguments and a bounded response.
func Flyctl(directory string) Runner {
	return func(ctx context.Context, args []string) ([]byte, error) {
		run, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		var stdout outputBuffer
		command := exec.CommandContext(run, "flyctl", args...)
		command.Dir, command.Stdout, command.WaitDelay = directory, &stdout, time.Second
		if err := command.Run(); err != nil {
			if cause := run.Err(); cause != nil {
				return nil, cause
			}
			return nil, errors.New("flyctl command failed")
		}
		return stdout.Bytes(), nil
	}
}

func normalize(options Options) (Options, error) {
	if !appName.MatchString(options.App) {
		return Options{}, fmt.Errorf("%w: invalid Fly app name", deployrollout.ErrInput)
	}
	if options.Run == nil {
		options.Run = Flyctl("")
	}
	return options, nil
}

func ParseFlyDuration(value string) time.Duration {
	if !duration.MatchString(value) {
		return 0
	}
	parsed, _ := time.ParseDuration(value)
	return parsed
}

func imageRef(value json.RawMessage) string {
	var text string
	if json.Unmarshal(value, &text) == nil {
		return text
	}
	image := flyObject(value)
	registry, repository := flyText(image["registry"]), flyText(image["repository"])
	if registry == "" || repository == "" {
		return ""
	}
	name := registry + "/" + repository
	if digest := flyText(image["digest"]); digest != "" {
		return name + "@" + digest
	}
	if tag := flyText(image["tag"]); tag != "" {
		return name + ":" + tag
	}
	return ""
}

func ParseMachineList(data []byte) ([]Machine, error) {
	var listing []json.RawMessage
	if len(data) > maxListBytes || json.Unmarshal(data, &listing) != nil || listing == nil {
		return nil, errOutput
	}
	result := make([]Machine, 0, len(listing))
	for _, row := range listing {
		item := flyObject(row)
		config := flyObject(item["config"])
		ref := imageRef(config["image"])
		if ref == "" {
			ref = imageRef(item["image_ref"])
		}
		version := flyText(item["instance_id"])
		if version == "" {
			version = flyText(item["version"])
		}
		machine := Machine{Instance: deployrollout.Instance{ID: flyText(item["id"])}, State: flyText(item["state"]), ImageRef: ref, Version: version}
		for _, service := range flyArray(config["services"]) {
			for _, check := range flyArray(flyObject(service)["checks"]) {
				grace := ParseFlyDuration(flyText(flyObject(check)["grace_period"]))
				machine.GracePeriod = max(machine.GracePeriod, grace)
			}
		}
		result = append(result, machine)
	}
	return result, nil
}

func flyText(raw json.RawMessage) string {
	var text string
	_ = json.Unmarshal(raw, &text)
	return text
}

func flyObject(raw json.RawMessage) map[string]json.RawMessage {
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(raw, &fields)
	return fields
}

func flyArray(raw json.RawMessage) []json.RawMessage {
	var items []json.RawMessage
	_ = json.Unmarshal(raw, &items)
	return items
}

func AssertHomogeneous(machines []Machine) (Target, error) {
	if len(machines) == 0 {
		return Target{}, fmt.Errorf("%w: Fly app has no machines", deployrollout.ErrInput)
	}
	target := Target{ImageRef: machines[0].ImageRef, MachineVersions: make(map[string]string, len(machines))}
	for _, machine := range machines {
		if !machineID.MatchString(machine.ID) || machine.State != "started" || machine.ImageRef == "" ||
			machine.Version == "" || target.MachineVersions[machine.ID] != "" {
			return Target{}, fmt.Errorf("%w: Fly machine target is incomplete, repeated or stopped", deployrollout.ErrInput)
		}
		if machine.ImageRef != target.ImageRef {
			return Target{}, fmt.Errorf("%w: Fly machines have mixed images", deployrollout.ErrInput)
		}
		target.IDs = append(target.IDs, machine.ID)
		target.MachineVersions[machine.ID] = machine.Version
	}
	return target, nil
}

func (o Options) list(ctx context.Context) ([]Machine, error) {
	response, err := o.Run(ctx, []string{"machine", "list", "--app", o.App, "--json"})
	if err != nil {
		return nil, err
	}
	return ParseMachineList(response)
}

func ListMachines(ctx context.Context, options Options) ([]Machine, error) {
	options, err := normalize(options)
	if err != nil {
		return nil, err
	}
	return options.list(ctx)
}

func (o Options) command(ctx context.Context, action, id string, extra ...string) error {
	if !machineID.MatchString(id) {
		return fmt.Errorf("%w: invalid Fly machine ID", deployrollout.ErrInput)
	}
	args := append([]string{"machine", action, id, "--app", o.App}, extra...)
	_, err := o.Run(ctx, args)
	return err
}

func (o Options) state(ctx context.Context, id string) (string, error) {
	machines, err := o.list(ctx)
	if err != nil {
		return "", err
	}
	for _, machine := range machines {
		if machine.ID == id {
			return machine.State, nil
		}
	}
	return "", nil
}

func poll(ctx context.Context, cadence time.Duration, check func(context.Context) (bool, error)) (bool, error) {
	timer := time.NewTicker(cadence)
	defer timer.Stop()
	for {
		if done, err := check(ctx); done || err != nil {
			return done, err
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-timer.C:
		}
	}
}

func timing(value, defaultValue time.Duration) time.Duration {
	if value > 0 {
		return value
	}
	return defaultValue
}

func instances(machines []Machine) []deployrollout.Instance {
	refs := make([]deployrollout.Instance, 0, len(machines))
	for _, machine := range machines {
		refs = append(refs, machine.Instance)
	}
	return refs
}
