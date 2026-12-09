package search

import (
	"encoding/json"
	"errors"
	"math"
)

// Pagination resolves the public defaults and checks that the requested page and offset fit in an int.
func (q Query) Pagination() (page, perPage, offset int, err error) {
	page, perPage = q.Page, q.PerPage
	if page == 0 {
		page = 1
	}
	if page < 1 || perPage < 0 {
		return 0, 0, 0, errors.New("search: invalid pagination")
	}
	if q.CountOnly {
		return page, 0, 0, nil
	}
	if perPage == 0 {
		perPage = 20
	}
	if page > math.MaxInt/perPage {
		return 0, 0, 0, errors.New("search: pagination exceeds a supported offset")
	}
	return page, perPage, (page - 1) * perPage, nil
}

func (q Query) MarshalJSON() ([]byte, error) {
	type query Query
	if !q.CountOnly {
		return json.Marshal(query(q))
	}
	return json.Marshal(struct {
		query
		PerPage int `json:"perPage"`
	}{query: query(q)})
}

func (q *Query) UnmarshalJSON(payload []byte) error {
	type query Query
	value := query(*q)
	wire := struct {
		*query
		Page    *int `json:"page"`
		PerPage *int `json:"perPage"`
	}{query: &value}
	if err := json.Unmarshal(payload, &wire); err != nil {
		return err
	}
	if wire.Page != nil {
		if *wire.Page < 1 {
			return errors.New("search: page must be positive")
		}
		value.Page = *wire.Page
	}
	if wire.PerPage != nil {
		if *wire.PerPage < 0 {
			return errors.New("search: perPage must be nonnegative")
		}
		value.PerPage = *wire.PerPage
		value.CountOnly = *wire.PerPage == 0
	}
	*q = Query(value)
	return nil
}
