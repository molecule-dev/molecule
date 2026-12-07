// Package realtime defines contracts for authorized realtime rooms and event delivery.
package realtime

import "context"

const Category = "realtime"

// Publisher sends a server-originated event to listeners of an authorized room.
type Publisher interface {
	Broadcast(context.Context, string, string, any) error
}
