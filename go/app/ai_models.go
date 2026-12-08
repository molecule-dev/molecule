package app

import (
	"maps"
	"net/http"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/aimodels"
)

func modelCatalogHandler(auth sessions, registry *bond.Registry, configured ai.Provider, clock func() time.Time) (http.HandlerFunc, error) {
	index, err := aimodels.DefaultIndex()
	if err != nil {
		return nil, err
	}
	list := func(w http.ResponseWriter, _ *http.Request, _ identity) {
		active, err := bond.Named[ai.Provider](registry, ai.Category)
		if err != nil {
			httpmiddleware.WriteError(w, http.StatusInternalServerError, "resource.error.internal", "Internal server error.")
			return
		}
		providers := slices.Collect(maps.Keys(active))
		if configured != nil {
			providers = append(providers, configured.Name())
		}
		models, err := index.Available(providers, clock())
		if err != nil {
			httpmiddleware.WriteError(w, http.StatusInternalServerError, "resource.error.internal", "Internal server error.")
			return
		}
		httpmiddleware.WriteJSON(w, http.StatusOK, aimodels.ListModelsResponse{Models: models})
	}
	return auth.requireWithError(list, func(w http.ResponseWriter) {
		httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
	}), nil
}
