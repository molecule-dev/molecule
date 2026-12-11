package d1

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const DefaultAPIURL = "https://api.cloudflare.com/client/v4"

var (
	accountID  = regexp.MustCompile(`^[a-fA-F0-9]{32}$`)
	databaseID = regexp.MustCompile(`^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$`)
)

type RESTConfig struct {
	AccountID, DatabaseID, APIToken, BaseURL string
	Timeout                                  time.Duration
	Client                                   httpclient.Client
}

type RESTBinding struct {
	wire      vendorwire.Transport
	path, key string
}

var _ Binding = (*RESTBinding)(nil)

// NewREST supports a native Go server with an explicitly configured Cloudflare D1 API database.
func NewREST(config RESTConfig) (*RESTBinding, error) {
	if config.BaseURL == "" {
		config.BaseURL = DefaultAPIURL
	}
	if strings.TrimRight(config.BaseURL, "/") == DefaultAPIURL && config.Client == nil {
		if config.AccountID == "" {
			config.AccountID = os.Getenv("CLOUDFLARE_ACCOUNT_ID")
		}
		if config.DatabaseID == "" {
			config.DatabaseID = os.Getenv("CLOUDFLARE_D1_DATABASE_ID")
		}
		if config.APIToken == "" {
			config.APIToken = os.Getenv("CLOUDFLARE_API_TOKEN")
		}
	}
	if !accountID.MatchString(config.AccountID) || !databaseID.MatchString(config.DatabaseID) || config.APIToken == "" {
		return nil, ErrBinding
	}
	wire, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &RESTBinding{wire: wire, path: "/accounts/" + config.AccountID + "/d1/database/" + config.DatabaseID + "/query", key: config.APIToken}, nil
}

func (*RESTBinding) String() string     { return "Cloudflare D1 REST binding" }
func (b *RESTBinding) GoString() string { return b.String() }

type cloudflareError int

func (e cloudflareError) Error() string {
	return fmt.Sprintf("Cloudflare D1: request failed (HTTP %d)", int(e))
}

func (b *RESTBinding) Execute(ctx context.Context, statement Statement) (Result, error) {
	header := make(http.Header)
	header.Set("Authorization", "Bearer "+b.key)
	header.Set("Content-Type", "application/json")
	// D1's SQLite blobs use numeric octets at JSON boundaries.
	params := append([]any{}, statement.Params...)
	for i, param := range params {
		if blob, ok := param.([]byte); ok {
			octets := make([]int, len(blob))
			for index, octet := range blob {
				octets[index] = int(octet)
			}
			params[i] = octets
		}
	}
	statement.Params = params
	response, err := b.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: b.path, Header: header, Body: statement})
	if err != nil {
		if ctx.Err() != nil {
			return Result{}, ctx.Err()
		}
		return Result{}, cloudflareError(response.Status)
	}
	var decoded struct {
		Success bool
		Result  []struct {
			Success bool
			Results []json.RawMessage
			Meta    struct{ Changes int64 }
		}
	}
	if json.Unmarshal(response.Body, &decoded) != nil || !decoded.Success || len(decoded.Result) != 1 || !decoded.Result[0].Success {
		return Result{}, cloudflareError(response.Status)
	}
	rows, err := decodeRows(decoded.Result[0].Results)
	if err != nil {
		return Result{}, err
	}
	return Result{Rows: rows, Changes: decoded.Result[0].Meta.Changes}, nil
}

func decodeRows(objects []json.RawMessage) (database.Rows, error) {
	result := database.Rows{Fields: make([]database.Field, 0), Values: make([][]any, 0, len(objects))}
	byName := make(map[string]int)
	for index, object := range objects {
		reader := json.NewDecoder(bytes.NewReader(object))
		reader.UseNumber()
		start, err := reader.Token()
		if err != nil || start != json.Delim('{') {
			return database.Rows{}, ErrRemote
		}
		current := make([]any, len(result.Fields))
		for reader.More() {
			field, err := reader.Token()
			name, valid := field.(string)
			if err != nil || !valid || name == "" {
				return database.Rows{}, ErrRemote
			}
			var value any
			if err := reader.Decode(&value); err != nil {
				return database.Rows{}, ErrRemote
			}
			if index == 0 {
				if _, duplicate := byName[name]; duplicate {
					return database.Rows{}, ErrRemote
				}
				byName[name] = len(result.Fields)
				result.Fields = append(result.Fields, database.Field{Name: name})
				current = append(current, nativeNumber(value))
			} else {
				pos, ok := byName[name]
				if !ok {
					return database.Rows{}, ErrRemote
				}
				current[pos] = nativeNumber(value)
			}
		}
		if _, err := reader.Token(); err != nil {
			return database.Rows{}, ErrRemote
		}
		result.Values = append(result.Values, current)
	}
	return result, nil
}

func nativeNumber(value any) any {
	if number, ok := value.(json.Number); ok {
		if whole, err := number.Int64(); err == nil {
			return whole
		}
		if fraction, err := number.Float64(); err == nil {
			return fraction
		}
	}
	return value
}
