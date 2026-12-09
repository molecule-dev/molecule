// Package realtime defines contracts for authorized realtime rooms and event delivery.
package realtime

import "context"

const Category = "realtime"

// Publisher sends a server-originated event to listeners of an authorized room.
type Publisher interface {
	Broadcast(context.Context, string, string, any) error
}

// SubjectPublisher narrows room broadcasts to specified authenticated subjects.
// A missing transport room has no recipients and is a successful scoped publication.
type SubjectPublisher interface {
	Publisher
	BroadcastToSubjects(context.Context, string, string, any, []string) error
}
