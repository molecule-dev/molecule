// Package geowire validates and formats geographic coordinates for vendors.
package geowire

import (
	"math"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/geolocation"
)

func Valid(point geolocation.Coordinates) bool {
	return !math.IsNaN(point.Lat) && !math.IsNaN(point.Lng) && math.Abs(point.Lat) <= 90 && math.Abs(point.Lng) <= 180
}

func String(point geolocation.Coordinates, lonFirst bool) string {
	lat := strconv.FormatFloat(point.Lat, 'f', -1, 64)
	lon := strconv.FormatFloat(point.Lng, 'f', -1, 64)
	if lonFirst {
		return lon + "," + lat
	}
	return lat + "," + lon
}

func Query(query string) error {
	if strings.TrimSpace(query) == "" || len(query) > 4096 {
		return geolocation.ErrQuery
	}
	return nil
}

func Distance(from, to geolocation.Coordinates, unit geolocation.DistanceUnit) (float64, error) {
	if !Valid(from) || !Valid(to) {
		return 0, geolocation.ErrCoordinates
	}
	radians := math.Pi / 180
	dLat, dLon := (to.Lat-from.Lat)*radians/2, (to.Lng-from.Lng)*radians/2
	a := math.Pow(math.Sin(dLat), 2) + math.Cos(from.Lat*radians)*math.Cos(to.Lat*radians)*math.Pow(math.Sin(dLon), 2)
	distance := 6371 * 2 * math.Asin(math.Sqrt(min(1, max(0, a))))
	if unit == geolocation.Miles {
		distance *= 0.621371
	}
	return distance, nil
}
