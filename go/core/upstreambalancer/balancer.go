// Package upstreambalancer defines selection and health tracking for upstreams.
package upstreambalancer

import (
	"errors"
	"strconv"
)

const Category = "upstream-balancer"

var ErrEmpty = errors.New("upstream balancer: upstream set is empty")

type Member struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Draining bool   `json:"draining,omitempty"`
}

func (m Member) Key() string { return m.Host + ":" + strconv.Itoa(m.Port) }

// Provider selects deployments using a separate cursor for each public host.
// Health and drain marks belong to the network address rather than the cursor.
type Provider interface {
	Name() string
	Pick(host string, members []Member) (Member, error)
	PickRetry(host string, avoid Member, members []Member) (Member, error)
	NoteFailure(Member)
	NoteSuccess(Member)
	IsSuspect(Member) bool
	MarkDraining(key string)
	ClearDraining(key string)
	IsDraining(Member) bool
	Reset()
}
