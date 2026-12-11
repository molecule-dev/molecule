package app

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
)

func recordUserEvent(events *requestanalytics.Middleware, name, userID string, properties analytics.Properties) {
	if events != nil {
		events.Record(analytics.Event{Name: name, UserID: userID, Properties: properties})
	}
}

func identifyUser(ctx context.Context, registry *bond.Registry, userID string, email, name *string) {
	if registry == nil || userID == "" {
		return
	}
	user := analytics.User{UserID: userID}
	if email != nil {
		user.Email = *email
	}
	if name != nil {
		user.Name = *name
	}
	_ = analytics.Identify(ctx, registry, user)
}
