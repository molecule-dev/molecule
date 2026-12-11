package revenuecat

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strconv"
)

// UnmarshalJSON preserves the vendor's property order for alias and expiry ties.
func (s *Subscriber) UnmarshalJSON(data []byte) error {
	type fields Subscriber
	var subscriber fields
	var raw = struct {
		*fields
		Entitlements  json.RawMessage `json:"entitlements"`
		Subscriptions json.RawMessage `json:"subscriptions"`
	}{fields: &subscriber}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	var err error
	subscriber.Entitlements, subscriber.entitlementOrder, err = decodeSubscriberMap[Entitlement](raw.Entitlements)
	if err != nil {
		return err
	}
	subscriber.Subscriptions, subscriber.subscriptionOrder, err = decodeSubscriberMap[Subscription](raw.Subscriptions)
	if err != nil {
		return err
	}
	*s = Subscriber(subscriber)
	return nil
}

func decodeSubscriberMap[T any](data json.RawMessage) (map[string]T, []string, error) {
	if len(data) == 0 || bytes.Equal(data, []byte("null")) {
		return nil, nil, nil
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	opening, err := decoder.Token()
	if err != nil || opening != json.Delim('{') {
		return nil, nil, errors.New("RevenueCat subscriber collection is not a JSON object")
	}
	entries := make(map[string]T)
	var order []string
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return nil, nil, err
		}
		name, ok := key.(string)
		if !ok {
			return nil, nil, errors.New("invalid RevenueCat subscriber key")
		}
		var value T
		if err := decoder.Decode(&value); err != nil {
			return nil, nil, err
		}
		if _, exists := entries[name]; !exists {
			order = append(order, name)
		}
		entries[name] = value
	}
	if _, err := decoder.Token(); err != nil {
		return nil, nil, err
	}
	// JavaScript enumerates canonical array-index properties before the other keys.
	slices.SortStableFunc(order, func(a, b string) int { return cmp.Compare(indexKey(a), indexKey(b)) })
	return entries, order, nil
}

func indexKey(value string) uint64 {
	const notIndex = 1<<32 - 1
	index, err := strconv.ParseUint(value, 10, 32)
	if err != nil || strconv.FormatUint(index, 10) != value {
		return notIndex
	}
	return index
}

func subscriberKeys[T any](entries map[string]T, vendorOrder []string) []string {
	if len(entries) == len(vendorOrder) {
		valid := true
		for _, name := range vendorOrder {
			if _, exists := entries[name]; !exists {
				valid = false
				break
			}
		}
		if valid {
			return vendorOrder
		}
	}
	return slices.Sorted(maps.Keys(entries))
}
