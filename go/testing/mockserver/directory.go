package mockserver

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"math"
	"net/http"
	"os"
	"slices"
	"strings"
)

const maxFixtureFileSize = 4 << 20
const maxFixtureSize = 64 << 20

// LoadFixtures builds HTTP fixtures from JSON resource and report files in directory.
func LoadFixtures(directory string) ([]Fixture, error) {
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, fmt.Errorf("mock server: open fixtures directory: %w", err)
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return nil, err
	}
	var routes []Fixture
	var total int
	for _, entry := range entries {
		name, isJSON := strings.CutSuffix(entry.Name(), ".json")
		if entry.IsDir() || !isJSON {
			continue
		}
		if !entry.Type().IsRegular() {
			return nil, fmt.Errorf("mock server: fixture %s must be a regular file", entry.Name())
		}
		data, err := readFixture(root, entry.Name())
		if err != nil {
			return nil, err
		}
		total += len(data)
		if total > maxFixtureSize {
			return nil, errors.New("mock server: fixture directory exceeds the size limit")
		}
		decoded, err := directoryRoutes(name, data)
		if err != nil {
			return nil, fmt.Errorf("mock server: invalid fixture %s: %w", entry.Name(), err)
		}
		routes = append(routes, decoded...)
	}
	if len(routes) == 0 {
		return nil, errors.New("mock server: no JSON fixture routes found")
	}
	return routes, nil
}

func readFixture(root *os.Root, name string) ([]byte, error) {
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxFixtureFileSize+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxFixtureFileSize {
		return nil, fmt.Errorf("mock server: fixture %s exceeds the size limit", name)
	}
	data = bytes.TrimSpace(data)
	if !json.Valid(data) {
		return nil, fmt.Errorf("mock server: invalid JSON in fixture %s", name)
	}
	return data, nil
}

func directoryRoutes(name string, data json.RawMessage) ([]Fixture, error) {
	switch data[0] {
	case '[':
		var records []json.RawMessage
		if err := json.Unmarshal(data, &records); err != nil {
			return nil, err
		}
		return resourceRoutes(name, records)
	case '{':
		if name != "reports" && name != "storefront" && name != "admin" {
			return resourceRoutes(name, []json.RawMessage{data})
		}
		var items map[string]json.RawMessage
		if err := json.Unmarshal(data, &items); err != nil {
			return nil, err
		}
		var routes []Fixture
		for _, key := range slices.Sorted(maps.Keys(items)) {
			value := items[key]
			path := name + "/" + key
			if name == "reports" {
				path = strings.TrimPrefix(key, "/")
				if !strings.Contains(path, "/") {
					path = "reports/" + path
				}
			}
			if value[0] == '[' && name == "admin" {
				children, err := directoryRoutes(path, value)
				if err != nil {
					return nil, err
				}
				routes = append(routes, children...)
				continue
			}
			empty := json.RawMessage(`{}`)
			if value[0] == '[' {
				empty = json.RawMessage(`[]`)
			}
			routes = append(routes, Fixture{Method: http.MethodGet, Path: "/api/" + path, Success: value, Empty: empty})
		}
		return routes, nil
	default:
		return nil, nil
	}
}

func resourceRoutes(name string, records []json.RawMessage) ([]Fixture, error) {
	path := "/api/" + name
	if name == "cart" {
		return cartRoutes(path, records)
	}
	item := json.RawMessage(`{}`)
	if len(records) != 0 && string(records[0]) != "null" {
		item = records[0]
	}
	return []Fixture{
		{Method: http.MethodGet, Path: path, Success: records, Empty: json.RawMessage(`[]`)},
		{Method: http.MethodGet, Path: path + "/:id", Success: item},
		{Method: http.MethodPost, Path: path, Success: item, Empty: item},
		{Method: http.MethodPut, Path: path + "/:id", Success: item, Empty: item},
		{Method: http.MethodPatch, Path: path + "/:id", Success: item, Empty: item},
		{Method: http.MethodDelete, Path: path + "/:id"},
	}, nil
}

type cartTotals struct {
	Items    []json.RawMessage `json:"items"`
	Subtotal float64           `json:"subtotal"`
	Shipping float64           `json:"shipping"`
	Tax      float64           `json:"tax"`
	Total    float64           `json:"total"`
}

func cartRoutes(path string, records []json.RawMessage) ([]Fixture, error) {
	empty := cartTotals{Items: []json.RawMessage{}}
	cart := cartTotals{Items: records}
	for _, item := range records {
		var line struct {
			Quantity any `json:"quantity"`
			Product  any `json:"product"`
		}
		if err := json.Unmarshal(item, &line); err != nil {
			return nil, err
		}
		quantity, ok := line.Quantity.(float64)
		if !ok {
			quantity = 1
		}
		product, _ := line.Product.(map[string]any)
		price, _ := product["price"].(float64)
		cart.Subtotal += quantity * price
	}
	if cart.Subtotal > 0 {
		cart.Shipping = 500
	}
	cart.Tax = math.Floor(cart.Subtotal*0.08 + 0.5)
	cart.Total = cart.Subtotal + cart.Shipping + cart.Tax
	promo := struct {
		cartTotals
		PromoApplied bool    `json:"promoApplied"`
		Discount     float64 `json:"discount"`
	}{cart, true, math.Floor(cart.Subtotal*0.1 + 0.5)}
	return []Fixture{
		{Method: http.MethodGet, Path: path, Success: cart, Empty: empty},
		{Method: http.MethodPost, Path: path, Success: cart, Empty: cart},
		{Method: http.MethodPost, Path: path + "/promo", Success: promo, Empty: cart, Error: "Invalid promo code"},
		{Method: http.MethodDelete, Path: path + "/:id", Success: empty, Empty: empty},
	}, nil
}
