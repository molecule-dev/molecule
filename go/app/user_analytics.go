package app

import (
	"github.com/molecule-dev/molecule/go/core/analytics"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
)

func recordUserEvent(events *requestanalytics.Middleware, name, userID string, properties analytics.Properties) {
	if events != nil {
		events.Record(analytics.Event{Name: name, UserID: userID, Properties: properties})
	}
}
