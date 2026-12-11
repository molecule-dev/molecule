package firmware

import (
	"bytes"
	"context"
	"encoding/json"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestPublishedFirmwareValidationWire(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_FIRMWARE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published Molecule firmware schemas")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the published firmware schemas")
	}
	type fixture struct {
		Schema string          `json:"schema"`
		Body   json.RawMessage `json:"body"`
	}
	inputs := []fixture{
		{"create", json.RawMessage(`{"version":"go-v1","device_type":"go-edge","file_size":true,"unknown":"go-ignore"}`)},
		{"create", json.RawMessage(`{"version":"go-v1","device_type":"go-edge","file_size":["\ufeff0x20"]}`)},
		{"create", json.RawMessage(`{"version":"go-v1","device_type":"go-edge","file_size":[[null]]}`)},
		{"create", json.RawMessage(`{"version":"go-v1","device_type":"go-edge","file_size":9007199254740991}`)},
		{"create", json.RawMessage(`{"version":"","device_type":null,"download_url":"relative","file_size":-1}`)},
		{"create", json.RawMessage(`{"file_size":9007199254740992,"checksum":123}`)},
		{"update", json.RawMessage(`{"file_size":null,"checksum":null,"download_url":null}`)},
		{"update", json.RawMessage(`{"release_notes":null,"status":"go-rejected","file_size":[true]}`)},
		{"update", json.RawMessage(`{"file_size":"Infinity"}`)},
		{"update", json.RawMessage(`{"file_size":1.5}`)},
		{"rollout", json.RawMessage(`{"firmware_id":"go-release","fleet_id":null,"device_ids":["go-device"]}`)},
		{"rollout", json.RawMessage(`{"device_ids":[null,42],"fleet_id":[],"strategy":"go-wrong"}`)},
		{"status", json.RawMessage(`{"status":"completed","error_message":null}`)},
		{"status", json.RawMessage(`{"status":1,"error_message":false}`)},
		{"status", json.RawMessage(`null`)},
		{"versions", json.RawMessage(`{}`)},
		{"versions", json.RawMessage(`{"device_type":["go-one","go-two"],"status":["draft","published"],"page":"0","limit":"501"}`)},
		{"versions", json.RawMessage(`{"page":"0b10","limit":"\ufeff0x20","status":"published"}`)},
		{"rollouts", json.RawMessage(`{"firmware_id":"go-release","status":"failed","limit":"50"}`)},
		{"rollouts", json.RawMessage(`{"status":"draft","page":["1","2"],"limit":"1.5"}`)},
	}
	start, err := json.Marshal(inputs)
	if err != nil {
		t.Fatal(err)
	}
	const program = `
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const folder = join(process.argv[1], 'node_modules', '@molecule', 'api-resource-firmware');
assert.equal(JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')).version, '1.1.1');
const api = await import(pathToFileURL(join(folder, 'dist', 'index.js')));
const schemas = {
  create: api.createFirmwareSchema, update: api.updateFirmwareSchema,
  rollout: api.createRolloutSchema, status: api.rolloutDeviceStatusSchema,
  versions: api.listFirmwareQuerySchema, rollouts: api.listRolloutsQuerySchema,
};
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const output = JSON.parse(Buffer.concat(chunks)).map(({schema, body}) => {
  const result = schemas[schema].safeParse(body);
  if (result.success) {
    if (schema === 'versions' || schema === 'rollouts') return {
      list: {
        Page: result.data.page, Limit: result.data.limit, Status: result.data.status,
        DeviceType: result.data.device_type, FirmwareID: result.data.firmware_id,
      },
    };
    return {size: result.data.file_size};
  }
  return {issues: result.error.issues.map(({path, code, message}) => ({field: path.join('.'), code, message}))};
});
process.stdout.write(JSON.stringify(output));
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference)
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(start)
	output, err := command.Output()
	if err != nil {
		t.Fatalf("published firmware validation could not run: %v", err)
	}
	type outcome struct {
		Size   *Size              `json:"size"`
		List   *ListOptions       `json:"list"`
		Issues []validation.Issue `json:"issues"`
	}
	var expected []outcome
	if err := json.Unmarshal(output, &expected); err != nil || len(expected) != len(inputs) {
		t.Fatal("published firmware validation evidence was incomplete")
	}
	for index, input := range inputs {
		var actual outcome
		switch input.Schema {
		case "create":
			value, issues := DecodeCreate(input.Body)
			actual.Size, actual.Issues = value.FileSize, issues
		case "update":
			value, issues := DecodeUpdate(input.Body)
			actual.Size, actual.Issues = value.FileSize, issues
		case "rollout":
			_, actual.Issues = DecodeRollout(input.Body)
		case "status":
			_, actual.Issues = DecodeStatus(input.Body)
		case "versions", "rollouts":
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(input.Body, &fields); err != nil {
				t.Fatal(err)
			}
			query := make(url.Values, len(fields))
			for key, raw := range fields {
				var values []string
				if json.Unmarshal(raw, &values) != nil {
					var scalar string
					if err := json.Unmarshal(raw, &scalar); err != nil {
						t.Fatal(err)
					}
					values = []string{scalar}
				}
				query[key] = values
			}
			parse := DecodeVersionsQuery
			if input.Schema == "rollouts" {
				parse = DecodeRolloutsQuery
			}
			value, issues := parse(query)
			actual.Issues = issues
			if len(issues) == 0 {
				actual.List = &value
			}
		}
		want := expected[index]
		if !reflect.DeepEqual(actual.Size, want.Size) || !reflect.DeepEqual(actual.List, want.List) || !slices.Equal(actual.Issues, want.Issues) {
			t.Errorf("firmware case %d (%s): Go issues %#v, expected %#v, values match %t",
				index+1, input.Schema, actual.Issues, want.Issues, reflect.DeepEqual(actual.Size, want.Size) && reflect.DeepEqual(actual.List, want.List))
		}
	}
}
