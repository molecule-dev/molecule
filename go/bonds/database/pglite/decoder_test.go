package pglite

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestEmbeddedPGliteColumnDecodersMatchPublishedOverrides(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned PGlite Node packages")
	}
	ctx := t.Context()
	const bigintOID, textOID = 20, 25
	const wide = int64(9007199254740993)
	decoders := map[uint32]database.ColumnDecoder{
		bigintOID: func(value any) (any, error) { return fmt.Sprintf("go-%d", value.(int64)), nil },
		textOID:   func(any) (any, error) { return nil, errors.New("go-internal-parser-detail") },
	}
	base := EmbeddedConfig{DataDir: filepath.Join(t.TempDir(), "go-pglite-parser"), ModulesDir: modules}
	configured := base
	configured.Int8AsString = true
	configured.ColumnDecoders = decoders
	decoded, err := OpenEmbedded(ctx, configured)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = decoded.Close() })
	plain, err := OpenEmbedded(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = plain.Close() })
	delete(decoders, bigintOID)
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedParserFixture)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var expected [][]any
	if err != nil || json.Unmarshal(output, &expected) != nil || !reflect.DeepEqual(expected, [][]any{{"go-9007199254740993", nil}}) {
		t.Fatal("the published PGlite fixture did not apply its custom bigint parser")
	}
	assertDecoded := func(rows database.Rows, err error) {
		t.Helper()
		if err != nil || !reflect.DeepEqual(rows.Values, expected) || len(rows.Fields) != 2 || rows.Fields[0].DataTypeID != bigintOID {
			t.Fatal("Go did not preserve the published override, null value and original SQL type")
		}
	}
	assertDecoded(decoded.Query(ctx, "SELECT 1; SELECT 9007199254740993::bigint, NULL::bigint"))
	if err := decoded.WithinTransaction(ctx, func(request context.Context, tx database.Transaction) error {
		assertDecoded(tx.Query(request, "SELECT $1::bigint, NULL::bigint", wide))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	rows, err := plain.Query(ctx, "SELECT $1::bigint", wide)
	if err != nil || !reflect.DeepEqual(rows.Values, [][]any{{wide}}) {
		t.Fatal("a column decoder changed the shared engine's other handle")
	}
	if _, err := decoded.Query(ctx, "SELECT 'go-invalid'::text"); err == nil || strings.Contains(err.Error(), "go-internal-parser-detail") {
		t.Fatal("a decoder failure was not returned as a sanitized query error")
	}
}

const publishedParserFixture = `
import { createPool } from '@molecule/api-database-pglite';
const pool = createPool({dataDir: 'memory://', int8AsString: true, pgliteOptions: {parsers: {20: raw => 'go-' + raw}}});
try {
  const row = await pool.query('SELECT 9007199254740993::bigint AS parsed, NULL::bigint AS missing');
  process.stdout.write(JSON.stringify(row.rows.map(({parsed, missing}) => [parsed, missing])));
} finally {
  await pool.end();
}
`
