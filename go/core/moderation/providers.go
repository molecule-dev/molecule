package moderation

import (
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// SetProvider selects the full provider, including report administration.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.Get[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := GetProvider(registry)
	return found
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.Require[Provider](registry, Category)
	if err != nil {
		return nil, notConfigured(registry, err, "contentModeration.error.noProvider",
			"Content moderation provider not configured. Bond a content-moderation provider first.")
	}
	return provider, nil
}

// SetClassifier selects scoring independently of the full provider.
func SetClassifier(registry *bond.Registry, classifier Classifier) error {
	return bond.Replace(registry, ClassifierCategory, classifier)
}

func GetClassifier(registry *bond.Registry) (Classifier, bool) {
	return bond.Get[Classifier](registry, ClassifierCategory)
}

func HasClassifier(registry *bond.Registry) bool {
	_, found := GetClassifier(registry)
	return found
}

func RequireClassifier(registry *bond.Registry) (Classifier, error) {
	classifier, err := bond.Require[Classifier](registry, ClassifierCategory)
	if err != nil {
		return nil, notConfigured(registry, err, "contentModeration.error.noClassifier",
			"Content classifier not configured. Bond one with setClassifier() (e.g. @molecule/api-content-moderation-openai).")
	}
	return classifier, nil
}

type configurationError struct {
	message string
	cause   error
}

func (e configurationError) Error() string { return e.message }
func (e configurationError) Unwrap() error { return e.cause }

func notConfigured(registry *bond.Registry, cause error, key, fallback string) error {
	translator, _ := i18n.GetProvider(registry)
	return configurationError{message: i18n.Translate(translator, key, nil, i18n.Options{Fallback: fallback}), cause: cause}
}
