// Package epoch formats the epoch-millisecond timestamps used in JSON exports.
package epoch

import (
	"fmt"
	"time"
)

func ISO(millis *float64) string {
	const jsDateLimit = 8640000000000000
	if millis == nil || *millis < -jsDateLimit || *millis > jsDateLimit {
		return ""
	}
	date := time.UnixMilli(int64(*millis)).UTC()
	if year := date.Year(); year < 0 || year > 9999 {
		return fmt.Sprintf("%+07d", year) + date.Format("-01-02T15:04:05.000Z")
	}
	return date.Format("2006-01-02T15:04:05.000Z")
}
