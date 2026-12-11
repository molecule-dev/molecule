package mockserver

import "encoding/json"

type serializedEndpoint struct {
	Method string `json:"method"`
	Path   string `json:"path"`
}

type serializedFixture struct {
	Endpoint serializedEndpoint `json:"endpoint"`
	Success  json.RawMessage    `json:"successResponse"`
	Empty    json.RawMessage    `json:"emptyResponse"`
	Error    json.RawMessage    `json:"errorResponse"`
}

// SerializeFixtures returns the fixture snapshot consumed by the JavaScript
// fixture fetch client. Registration order is preserved for route precedence.
func (s *Server) SerializeFixtures() ([]byte, error) {
	endpoints := make([][2]any, len(s.routes))
	for _, route := range s.routes {
		endpoints[route.registration] = [2]any{route.key, serializedFixture{
			Endpoint: serializedEndpoint{Method: route.method, Path: route.path},
			Success:  route.responses.success,
			Empty:    route.responses.empty,
			Error:    route.responses.failure,
		}}
	}
	return json.Marshal(struct {
		AppType   string   `json:"appType"`
		Endpoints [][2]any `json:"endpoints"`
	}{s.appType, endpoints})
}
