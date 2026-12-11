// Package app assembles the Molecule Go runtime and its HTTP resources.
package app

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"slices"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/bonds/jwt/hs256"
	notificationdb "github.com/molecule-dev/molecule/go/bonds/notificationcenter/database"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	memorylimit "github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	chiserver "github.com/molecule-dev/molecule/go/bonds/server/chi"
	"github.com/molecule-dev/molecule/go/bonds/twofactor/totp"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aidecisions"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/aisummary"
	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/deploytarget"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/emailtemplates"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/encryption"
	"github.com/molecule-dev/molecule/go/core/entitlements"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/esign"
	"github.com/molecule-dev/molecule/go/core/externalauth"
	"github.com/molecule-dev/molecule/go/core/featureflags"
	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/moderation"
	"github.com/molecule-dev/molecule/go/core/notificationcenter"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/shipping"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/core/videorooms"
	"github.com/molecule-dev/molecule/go/core/weather"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/locales"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
	"github.com/molecule-dev/molecule/go/middleware/billingroutes"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/activityfeed"
	"github.com/molecule-dev/molecule/go/resources/address"
	"github.com/molecule-dev/molecule/go/resources/aiconversation"
	"github.com/molecule-dev/molecule/go/resources/apikey"
	"github.com/molecule-dev/molecule/go/resources/article"
	"github.com/molecule-dev/molecule/go/resources/booking"
	"github.com/molecule-dev/molecule/go/resources/bookmark"
	"github.com/molecule-dev/molecule/go/resources/cart"
	"github.com/molecule-dev/molecule/go/resources/comment"
	"github.com/molecule-dev/molecule/go/resources/course"
	deviceresource "github.com/molecule-dev/molecule/go/resources/device"
	"github.com/molecule-dev/molecule/go/resources/deviceauthtoken"
	"github.com/molecule-dev/molecule/go/resources/eventtype"
	"github.com/molecule-dev/molecule/go/resources/featureflag"
	"github.com/molecule-dev/molecule/go/resources/firmware"
	"github.com/molecule-dev/molecule/go/resources/follow"
	"github.com/molecule-dev/molecule/go/resources/forumthread"
	"github.com/molecule-dev/molecule/go/resources/grade"
	"github.com/molecule-dev/molecule/go/resources/inventory"
	"github.com/molecule-dev/molecule/go/resources/invoice"
	"github.com/molecule-dev/molecule/go/resources/journal"
	"github.com/molecule-dev/molecule/go/resources/medication"
	"github.com/molecule-dev/molecule/go/resources/meeting"
	"github.com/molecule-dev/molecule/go/resources/message"
	"github.com/molecule-dev/molecule/go/resources/notificationpreferences"
	"github.com/molecule-dev/molecule/go/resources/order"
	"github.com/molecule-dev/molecule/go/resources/paymentmethod"
	"github.com/molecule-dev/molecule/go/resources/product"
	"github.com/molecule-dev/molecule/go/resources/project"
	"github.com/molecule-dev/molecule/go/resources/property"
	"github.com/molecule-dev/molecule/go/resources/reaction"
	"github.com/molecule-dev/molecule/go/resources/readings"
	"github.com/molecule-dev/molecule/go/resources/reputation"
	"github.com/molecule-dev/molecule/go/resources/review"
	"github.com/molecule-dev/molecule/go/resources/roomtype"
	"github.com/molecule-dev/molecule/go/resources/share"
	"github.com/molecule-dev/molecule/go/resources/statuspage"
	"github.com/molecule-dev/molecule/go/resources/streak"
	"github.com/molecule-dev/molecule/go/resources/subscriber"
	"github.com/molecule-dev/molecule/go/resources/tag"
	"github.com/molecule-dev/molecule/go/resources/task"
	"github.com/molecule-dev/molecule/go/resources/template"
	"github.com/molecule-dev/molecule/go/resources/thread"
	"github.com/molecule-dev/molecule/go/resources/trash"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
	"github.com/molecule-dev/molecule/go/resources/versionhistory"
	"github.com/molecule-dev/molecule/go/resources/wikipage"
	"github.com/molecule-dev/molecule/go/resources/workspace"
	"github.com/molecule-dev/molecule/go/utilities/activitycapture"
)

// Resource identifies built-in HTTP routes and their dependencies.
type Resource string

const (
	ResourceAIConversation          Resource = "@molecule/api-resource-ai-conversation"
	ResourceAIModels                Resource = "@molecule/api-resource-ai-models"
	ResourceUser                    Resource = "@molecule/api-resource-user"
	ResourceDevice                  Resource = "@molecule/api-resource-device"
	ResourceDeviceAuthToken         Resource = "@molecule/api-resource-device-auth-token"
	ResourceAPIKey                  Resource = "@molecule/api-resource-api-key"
	ResourceBookmark                Resource = "@molecule/api-resource-bookmark"
	ResourceActivityFeed            Resource = "@molecule/api-resource-activity-feed"
	ResourceAddress                 Resource = "@molecule/api-resource-address"
	ResourceArticle                 Resource = "@molecule/api-resource-article"
	ResourceBooking                 Resource = "@molecule/api-resource-booking"
	ResourceCart                    Resource = "@molecule/api-resource-cart"
	ResourceComment                 Resource = "@molecule/api-resource-comment"
	ResourceCourse                  Resource = "@molecule/api-resource-course"
	ResourceEventType               Resource = "@molecule/api-resource-event-type"
	ResourceFeatureFlag             Resource = "@molecule/api-resource-feature-flag"
	ResourceFirmware                Resource = "@molecule/api-resource-firmware"
	ResourceFollow                  Resource = "@molecule/api-resource-follow"
	ResourceForumThread             Resource = "@molecule/api-resource-forum-thread"
	ResourceGrade                   Resource = "@molecule/api-resource-grade"
	ResourceInventory               Resource = "@molecule/api-resource-inventory"
	ResourceInvoice                 Resource = "@molecule/api-resource-invoice"
	ResourceJournalEntry            Resource = "@molecule/api-resource-journal-entry"
	ResourceMedication              Resource = "@molecule/api-resource-medication"
	ResourceMeeting                 Resource = "@molecule/api-resource-meeting"
	ResourceMessage                 Resource = "@molecule/api-resource-message"
	ResourceNotification            Resource = "@molecule/api-resource-notification"
	ResourceNotificationPreferences Resource = "@molecule/api-notifications-preferences"
	ResourceOrder                   Resource = "@molecule/api-resource-order"
	ResourcePayment                 Resource = "@molecule/api-resource-payment"
	ResourcePaymentMethod           Resource = "@molecule/api-resource-payment-method"
	ResourceProduct                 Resource = "@molecule/api-resource-product"
	ResourceProject                 Resource = "@molecule/api-resource-project"
	ResourceProperty                Resource = "@molecule/api-resource-property"
	ResourceReaction                Resource = "@molecule/api-resource-reaction"
	ResourceReadings                Resource = "@molecule/api-resource-readings"
	ResourceReputation              Resource = "@molecule/api-reputation"
	ResourceReview                  Resource = "@molecule/api-resource-review"
	ResourceRoomType                Resource = "@molecule/api-resource-room-type"
	ResourceShare                   Resource = "@molecule/api-resource-share"
	ResourceStatusPage              Resource = "@molecule/api-resource-status-page"
	ResourceStreak                  Resource = "@molecule/api-streak"
	ResourceSubscriber              Resource = "@molecule/api-resource-subscriber"
	ResourceTag                     Resource = "@molecule/api-resource-tag"
	ResourceTask                    Resource = "@molecule/api-resource-task"
	ResourceTemplate                Resource = "@molecule/api-resource-template"
	ResourceThread                  Resource = "@molecule/api-resource-thread"
	ResourceTrash                   Resource = "@molecule/api-trash"
	ResourceVersionHistory          Resource = "@molecule/api-resource-version-history"
	ResourceWikiPage                Resource = "@molecule/api-resource-wiki-page"
	ResourceWorkspace               Resource = "@molecule/api-resource-workspace"
)

// Config supplies database and authentication configuration to a Molecule app.
type Config struct {
	Database       database.Pool
	DataStore      database.DataStore
	JWTSecret      string
	AllowedOrigins []string
	// RequiredSingletons lists explicit bond categories startup must validate.
	RequiredSingletons []string
	// BondSettings applies to this application's provider registry.
	BondSettings bond.Config
	// Optional provider overrides are registered as application-scoped bonds.
	Tokens    jwt.Provider
	Passwords password.Provider
	TwoFactor twofactor.Provider
	I18n      i18n.Provider
	Logger    logger.Logger
	Secrets   secrets.Provider
	// LocaleCatalogs adds named embedded catalogs to the default application translator.
	LocaleCatalogs []string
	// ExternalAuth verifies identities for application handlers through the scoped registry.
	ExternalAuth externalauth.Provider
	// ESign supplies signature requests and webhook verification to application handlers.
	ESign esign.Provider
	// Shipping supplies rate quotes, label management, and tracking to application handlers.
	Shipping shipping.Provider
	// ModerationClassifier scores content. Moderation also manages user reports.
	ModerationClassifier moderation.Classifier
	Moderation           moderation.Provider
	// ErrorTracking supplies scoped error reporting for application code.
	ErrorTracking errortracking.Provider
	// Encryption protects bodies written by resources that support encryption at rest.
	Encryption encryption.Provider
	// FirmwareInventory resolves owned IoT devices and persists their update commands.
	FirmwareInventory firmware.Inventory
	// FirmwareDeviceAuth resolves the owner and device authorized to report update status.
	FirmwareDeviceAuth func(*http.Request) (firmware.DeviceIdentity, error)
	// Analytics is caller-owned. AnalyticsMiddleware enables API request events.
	Analytics           analytics.Provider
	AnalyticsMiddleware *requestanalytics.Config
	// ChatProvider chooses the default when multiple chat providers are configured.
	ChatProvider ai.Provider
	// ChatProviders lists named backends available to application code and the catalog.
	ChatProviders map[string]ai.Provider
	// CodeSandbox and CodeSandboxes configure the default and named compute backends.
	CodeSandbox   codesandbox.Provider
	CodeSandboxes map[string]codesandbox.Provider
	// SandboxHostingProvider selects a named backend required to support public hosting.
	SandboxHostingProvider string
	Decisions              aidecisions.Provider
	Embeddings             embeddings.Provider
	Translation            translation.Provider
	VectorStore            vectorstore.Provider
	Speech                 aispeech.Provider
	Video                  aivideo.Provider
	// AIImageGeneration and AISummarization supply optional providers to application code.
	AIImageGeneration aiimage.Provider
	AISummarization   aisummary.Provider
	// ConversationModels lists models that authenticated callers may request by name.
	ConversationModels []string
	FeatureFlags       featureflags.Provider
	NotificationCenter notificationcenter.Provider
	// PushNotifications supplies the optional public browser subscription key.
	PushNotifications pushnotifications.Provider
	// SMS supplies the delivery provider for application code and custom routes.
	SMS sms.Provider
	// Uploads is the optional storage provider for multipart routes.
	Uploads uploads.Provider
	// Search supplies the application-scoped full-text search provider.
	Search search.Provider
	// Geolocation supplies geocoding, reverse geocoding, and location lookup to application handlers.
	Geolocation geolocation.Provider
	// Weather supplies metric weather observations and forecasts to application handlers.
	Weather weather.Provider
	// Channel is the explicit default, with optional named messaging providers.
	Channel          channel.Provider
	ChannelProviders map[string]channel.Provider
	// VideoRooms and Webhooks supply the room and delivery services for custom routes.
	VideoRooms videorooms.Provider
	Webhooks   webhook.Provider
	// DeployTargets selects explicitly named release publishers for this app.
	DeployTargets map[string]deploytarget.Provider
	// Realtime optionally broadcasts events to the app's authorized rooms.
	Realtime realtime.Publisher
	// RealtimeSetup registers the app's realtime handlers and guards before binding its transport.
	RealtimeSetup func(*realtime.Service) error
	Permissions   permissions.Provider
	// StatusPageAdminClaims resolves optional trusted claims for status page administration.
	StatusPageAdminClaims statuspage.AdminClaimsResolver
	// ResourceAccess configures explicit read and write policies for polymorphic parents.
	ResourceAccess map[string]resource.AccessPolicy
	// AllowGuestComments permits anonymous posting when the parent policy allows it.
	AllowGuestComments bool
	// ShareOwners authorizes only callers who can administer the specified parent.
	ShareOwners map[string]resource.AccessPolicy
	ShareTeams  share.TeamResolver
	// ForumThreadPath overrides the public forum router mount path.
	ForumThreadPath string
	// TagOwners grants tag association writes to owners of explicitly registered resource types.
	TagOwners map[string]tag.OwnerResolver
	// VersionOwners authorizes access to snapshots for explicitly registered resource types.
	VersionOwners map[string]versionhistory.OwnerResolver
	// VersionHistoryAdmin enables cross-owner version operations for authorized staff.
	VersionHistoryAdmin bool
	// TrashOwners authorizes snapshot creation and TrashRestore restores each registered type.
	TrashOwners  map[string]trash.OwnerResolver
	TrashRestore map[string]trash.RestoreCallback
	// TrashAdmin enables cross-owner inspection, restoration, and purge for authorized staff.
	TrashAdmin bool
	// CartPricing supplies authoritative item prices when the built-in product catalog is absent.
	CartPricing cart.PriceResolver
	// CartCurrency defaults to USD for the built-in product catalog.
	CartCurrency string
	// OrderPricing supplies trusted quotes when the built-in product catalog is absent.
	OrderPricing order.PriceResolver
	// OrderCurrency defaults to USD for the built-in product catalog.
	OrderCurrency string
	// OrderTerms supplies trusted tax, shipping, discounts and verified payment references.
	OrderTerms order.TermsResolver
	// OrderMerchant controls merchant lifecycle actions by actor and order ID.
	OrderMerchant order.MerchantAuthorizer
	// OrderLifecyclePolicy authorizes merchant actions with the persisted order
	// and originating HTTP request. Configure only one order merchant policy.
	// Without a policy, merchant actions are denied.
	OrderLifecyclePolicy func(context.Context, order.LifecycleChange, *http.Request) (bool, error)
	// ReputationThresholds overrides the default score levels when selected.
	ReputationThresholds []int64
	// StreakRules provides server-side reset windows and freezes for the streak resource.
	StreakRules streak.ConfigResolver
	// WikiPageSearch optionally indexes wiki text in a trusted search provider.
	WikiPageSearch wikipage.Indexer
	// ArticleWire adapts the article API's request and response shapes for this app.
	ArticleWire resource.HandlerOptions
	// PaymentMethods supplies the provider for saved-card setup and management.
	PaymentMethods payments.MethodProvider
	// BillingPlans defines the trusted provider identifiers for paid plans.
	BillingPlans []payments.Plan
	// BillingProviders verifies hosted subscriptions or native store receipts.
	BillingProviders map[string]payments.Verifier
	BillingRedirects payments.RedirectConfig
	// BillingTiers enables the frontend pricing and customer billing routes.
	BillingTiers         *billingroutes.Tiers
	BillingRouteProvider string
	// PaymentNotificationSecret protects non-signature payment notification webhooks.
	PaymentNotificationSecret string
	// EntitlementCache configures the app-scoped effective plan cache.
	EntitlementCache entitlements.CacheConfig
	// RateLimiter optionally shares account-route rate limits across app instances.
	RateLimiter ratelimit.Provider
	// AuthRateLimits overrides per-scope windows and dual IP+account ceilings for auth endpoints.
	AuthRateLimits AuthRateLimitConfig
	OAuthProviders map[string]oauth.Provider
	OAuthVerifiers map[string]oauth.Verifier
	OAuthOrigin    string
	Emails         emails.Transport
	InboundEmail   emailsinbound.Provider
	EmailFrom      mail.Address
	// EmailTemplates adds or overrides application-scoped email templates.
	EmailTemplates      []emailtemplates.Template
	PasswordResetOrigin string
	AppName             string
	// Resources defaults to the complete built-in selection when nil.
	Resources     []Resource
	SecureCookies bool
	// AuthScheme advertises an HTTP Authorization label. It defaults to
	// AUTH_SCHEME or Bearer and continues accepting Token and Bearer.
	AuthScheme string
	// AllowCookieSession overrides the cookie policy for a customized scheme.
	AllowCookieSession *bool
	// SessionRefreshAfter sets the minimum session age for automatic refresh.
	// Zero uses the default of 30 minutes.
	SessionRefreshAfter time.Duration
	// ShouldRefreshSession can deny automatic reissue for a verified session.
	ShouldRefreshSession func(userresource.SessionRefreshState, *http.Request) bool
	// PartitionedCookies requires secure cookies and explicit trusted origins.
	PartitionedCookies bool
	// Clock optionally supplies the application clock for deterministic tests.
	Clock func() time.Time
}

// Application is a net/http handler with an application-scoped bond registry.
type Application struct {
	handler       http.Handler
	pool          database.Pool
	bonds         *bond.Registry
	secrets       *secrets.Service
	realtime      *realtime.Service
	metrics       *requestanalytics.Middleware
	accounts      userresource.AccountService
	sessions      *sessions
	accountRoutes func(chi.Router)
}

// New assembles the app and applies its schema. On success the application owns
// the pool. On failure ownership remains with the caller.
func New(ctx context.Context, cfg Config) (*Application, error) {
	if cfg.SessionRefreshAfter < 0 {
		return nil, errors.New("app: session refresh age must be positive")
	}
	if err := cfg.AuthRateLimits.validate(); err != nil {
		return nil, err
	}
	if cfg.PartitionedCookies && (!cfg.SecureCookies || len(cfg.AllowedOrigins) == 0) {
		return nil, fmt.Errorf("app: partitioned cookies require secure cookies and explicit allowed origins")
	}
	if cfg.I18n != nil && len(cfg.LocaleCatalogs) > 0 {
		return nil, errors.New("app: use either a custom translator or additional embedded locale catalogs")
	}
	policy, err := httpmiddleware.NewOriginPolicy(cfg.AllowedOrigins)
	if err != nil {
		return nil, err
	}
	resources, err := selectResources(cfg.Resources)
	if err != nil {
		return nil, err
	}
	if cfg.BillingTiers != nil && !resources[ResourcePayment] {
		return nil, fmt.Errorf("app: billing tiers require the payment resource")
	}
	if cfg.TrashAdmin && (!resources[ResourceTrash] || cfg.Permissions == nil) {
		return nil, fmt.Errorf("app: trash administration requires the trash resource and a permissions provider")
	}
	if cfg.VersionHistoryAdmin && (!resources[ResourceVersionHistory] || cfg.Permissions == nil) {
		return nil, fmt.Errorf("app: version history administration requires its resource and a permissions provider")
	}
	registry := new(bond.Registry)
	registry.Configure(cfg.BondSettings)
	for _, category := range cfg.RequiredSingletons {
		if err := registry.ExpectSingleton(category); err != nil {
			return nil, err
		}
	}
	if err := bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.BodyParser); err != nil {
		return nil, err
	}
	if err := bond.Register(registry, httpmiddleware.JSONParserCategory, httpmiddleware.NewJSONBodyParser); err != nil {
		return nil, err
	}
	if err := bond.Register(registry, httpmiddleware.UploadParserCategory, httpmiddleware.NewUploadParser); err != nil {
		return nil, err
	}
	if err := bond.Register(registry, httpmiddleware.CookieParserCategory, httpmiddleware.CookieParser); err != nil {
		return nil, err
	}
	if err := bond.Register(registry, httpmiddleware.CookieFactoryCategory, httpmiddleware.NewCookieParser); err != nil {
		return nil, err
	}
	if err := bond.Register(registry, httpmiddleware.CORSCategory, policy.Wrap); err != nil {
		return nil, err
	}
	if err := bond.Register(registry, httpmiddleware.CORSFactoryCategory, httpmiddleware.NewCORS); err != nil {
		return nil, err
	}
	if err := bond.Register(registry, httpmiddleware.RequestLoggingCategory, httpmiddleware.NewRequestLog); err != nil {
		return nil, err
	}
	origin, err := configuredOrigin(cfg.OAuthOrigin)
	if err != nil {
		return nil, err
	}
	oauthConfigured := len(cfg.OAuthProviders) != 0 || len(cfg.OAuthVerifiers) != 0
	if oauthConfigured && !resources[ResourceUser] {
		return nil, fmt.Errorf("app: OAuth providers require the user resource")
	}
	for name, provider := range cfg.OAuthProviders {
		if err = oauth.RegisterProvider(registry, name, provider); err != nil {
			return nil, err
		}
	}
	for name, verifier := range cfg.OAuthVerifiers {
		if err = oauth.RegisterProvider(registry, name, verifier); err != nil {
			return nil, err
		}
	}
	if err = bond.Register(registry, database.Category, cfg.Database); err != nil {
		return nil, err
	}
	if native, ok := cfg.Database.(database.MigrationProvider); ok {
		if err = database.SetMigrator(registry, native.RunMigrations); err != nil {
			return nil, err
		}
	}
	dataStore := cfg.DataStore
	if dataStore == nil {
		if provider, ok := cfg.Database.(database.Stores); ok {
			dataStore = provider.DataStore()
		}
	}
	if dataStore != nil {
		if err = bond.Register(registry, database.StoreCategory, dataStore); err != nil {
			return nil, err
		}
	}
	if resources[ResourceBookmark] && dataStore == nil {
		return nil, fmt.Errorf("app: bookmarks require a database data store")
	}
	if resources[ResourceFollow] && dataStore == nil {
		return nil, fmt.Errorf("app: follows require a database data store")
	}
	if resources[ResourceFeatureFlag] && dataStore == nil {
		return nil, fmt.Errorf("app: feature flag routes require a database data store")
	}
	if resources[ResourceTag] && dataStore == nil {
		return nil, fmt.Errorf("app: tag routes require a database data store")
	}
	if resources[ResourceStatusPage] && dataStore == nil {
		return nil, fmt.Errorf("app: status page routes require a database data store")
	}
	if resources[ResourceVersionHistory] && dataStore == nil {
		return nil, fmt.Errorf("app: version history routes require a database data store")
	}
	if cfg.FeatureFlags != nil {
		if err = bond.Register(registry, featureflags.Category, cfg.FeatureFlags); err != nil {
			return nil, err
		}
	}
	realtimeService := realtime.New(registry)
	if cfg.RealtimeSetup != nil {
		if err = cfg.RealtimeSetup(realtimeService); err != nil {
			return nil, err
		}
	}
	if cfg.Realtime != nil {
		if provider, ok := cfg.Realtime.(realtime.Provider); ok {
			err = realtimeService.SetProvider(provider)
		} else {
			err = bond.Register(registry, realtime.Category, cfg.Realtime)
		}
		if err != nil {
			return nil, err
		}
	}
	if cfg.Permissions != nil {
		if err = bond.Register(registry, permissions.Category, cfg.Permissions); err != nil {
			return nil, err
		}
	}
	for _, name := range slices.Sorted(maps.Keys(cfg.ChatProviders)) {
		if err = bond.RegisterNamed(registry, ai.Category, name, cfg.ChatProviders[name]); err != nil {
			return nil, err
		}
	}
	for _, name := range slices.Sorted(maps.Keys(cfg.CodeSandboxes)) {
		if err = bond.RegisterNamed(registry, codesandbox.Category, name, cfg.CodeSandboxes[name]); err != nil {
			return nil, err
		}
	}
	for _, entry := range []struct {
		category string
		provider any
	}{
		{ai.Category, cfg.ChatProvider}, {aidecisions.Category, cfg.Decisions}, {embeddings.Category, cfg.Embeddings},
		{translation.Category, cfg.Translation}, {vectorstore.Category, cfg.VectorStore}, {aivideo.Category, cfg.Video},
		{aiimage.Category, cfg.AIImageGeneration}, {aisummary.Category, cfg.AISummarization},
		{codesandbox.Category, cfg.CodeSandbox}, {externalauth.Category, cfg.ExternalAuth},
		{esign.Category, cfg.ESign}, {shipping.Category, cfg.Shipping},
		{moderation.Category, cfg.Moderation}, {moderation.ClassifierCategory, cfg.ModerationClassifier},
	} {
		if entry.provider != nil {
			if err = bond.Register(registry, entry.category, entry.provider); err != nil {
				return nil, err
			}
		}
	}
	if cfg.SandboxHostingProvider != "" {
		if _, err := codesandbox.RequireHostingProvider(registry, cfg.SandboxHostingProvider); err != nil {
			return nil, fmt.Errorf("app: configured sandbox hosting provider is unavailable: %w", err)
		}
	}
	if cfg.Speech != nil {
		if err = aispeech.SetProvider(registry, cfg.Speech); err != nil {
			return nil, err
		}
	}
	if cfg.Encryption != nil {
		if err = bond.Register(registry, encryption.Category, cfg.Encryption); err != nil {
			return nil, err
		}
	}
	cardProvider := cfg.PaymentMethods
	if verifier := cfg.BillingProviders[paymentmethod.ProviderName]; cardProvider == nil && verifier != nil {
		cardProvider, _ = verifier.(payments.MethodProvider)
	}
	if cardProvider != nil && (!resources[ResourcePayment] || cfg.BillingProviders[paymentmethod.ProviderName] == nil) {
		if err = bond.RegisterNamed(registry, payments.Category, paymentmethod.ProviderName, cardProvider); err != nil {
			return nil, err
		}
	}
	transactionalStore, supportsTransactions := dataStore.(database.TransactionalDataStore)
	var billing *userBilling
	if resources[ResourcePayment] {
		billing, err = newUserBilling(cfg, registry, transactionalStore)
		if err != nil {
			return nil, err
		}
	}
	if (resources[ResourceReaction] || resources[ResourceComment]) && !supportsTransactions {
		return nil, fmt.Errorf("app: comments and reactions require a transactional database data store")
	}
	if resources[ResourceReview] && !supportsTransactions {
		return nil, fmt.Errorf("app: reviews require a transactional database data store")
	}
	if resources[ResourceArticle] && !supportsTransactions {
		return nil, fmt.Errorf("app: articles require a transactional database data store")
	}
	if resources[ResourceActivityFeed] && !supportsTransactions {
		return nil, fmt.Errorf("app: activity feed requires a transactional database data store")
	}
	if resources[ResourceReputation] && !supportsTransactions {
		return nil, fmt.Errorf("app: reputation requires a transactional database data store")
	}
	if resources[ResourceStreak] && !supportsTransactions {
		return nil, fmt.Errorf("app: streak requires a transactional database data store")
	}
	if resources[ResourceWikiPage] && !supportsTransactions {
		return nil, fmt.Errorf("app: wiki pages require a transactional database data store")
	}
	if resources[ResourceWorkspace] && !supportsTransactions {
		return nil, fmt.Errorf("app: workspaces require a transactional database data store")
	}
	if (resources[ResourceMeeting] || resources[ResourceEventType]) && !supportsTransactions {
		return nil, fmt.Errorf("app: meetings and event types require a transactional database data store")
	}
	if resources[ResourceBooking] && !supportsTransactions {
		return nil, fmt.Errorf("app: bookings require a transactional database data store")
	}
	if resources[ResourceProperty] && !supportsTransactions {
		return nil, fmt.Errorf("app: properties require a transactional database data store")
	}
	if resources[ResourceJournalEntry] && !supportsTransactions {
		return nil, fmt.Errorf("app: journal entries require a transactional database data store")
	}
	if resources[ResourceGrade] && !supportsTransactions {
		return nil, fmt.Errorf("app: grade routes require a transactional database data store")
	}
	if resources[ResourceProject] && !supportsTransactions {
		return nil, fmt.Errorf("app: project routes require a transactional database data store")
	}
	if resources[ResourceProduct] && !supportsTransactions {
		return nil, fmt.Errorf("app: product routes require a transactional database data store")
	}
	if (resources[ResourceThread] || resources[ResourceForumThread]) && !supportsTransactions {
		return nil, fmt.Errorf("app: threads require a transactional database data store")
	}
	forumPath := ""
	if resources[ResourceForumThread] {
		forumPath, err = forumThreadPath(cfg.ForumThreadPath, resources[ResourceThread])
		if err != nil {
			return nil, err
		}
	}
	if resources[ResourceTask] && !supportsTransactions {
		return nil, fmt.Errorf("app: task routes require a transactional database data store")
	}
	if resources[ResourceSubscriber] && !supportsTransactions {
		return nil, fmt.Errorf("app: subscriber routes require a transactional database data store")
	}
	if resources[ResourceTrash] && !supportsTransactions {
		return nil, fmt.Errorf("app: trash routes require a transactional database data store")
	}
	if resources[ResourceAddress] && !supportsTransactions {
		return nil, fmt.Errorf("app: addresses require a transactional database data store")
	}
	if resources[ResourceCart] && !supportsTransactions {
		return nil, fmt.Errorf("app: carts require a transactional database data store")
	}
	if resources[ResourceMessage] && !supportsTransactions {
		return nil, fmt.Errorf("app: direct messages require a transactional database data store")
	}
	if resources[ResourceInventory] && !supportsTransactions {
		return nil, fmt.Errorf("app: inventory routes require a transactional database data store")
	}
	if resources[ResourceOrder] && !supportsTransactions {
		return nil, fmt.Errorf("app: order routes require a transactional database data store")
	}
	if resources[ResourcePaymentMethod] && !supportsTransactions {
		return nil, fmt.Errorf("app: saved payment methods require a transactional database data store")
	}
	orderPricing := cfg.OrderPricing
	if resources[ResourceOrder] && orderPricing == nil {
		if !resources[ResourceProduct] {
			return nil, fmt.Errorf("app: order requires the product catalog or an authoritative price resolver")
		}
		orderPricing, err = catalogOrderPricing(cfg.OrderCurrency)
		if err != nil {
			return nil, err
		}
	}
	cartPricing := cfg.CartPricing
	if resources[ResourceCart] && cartPricing == nil {
		if !resources[ResourceProduct] {
			return nil, fmt.Errorf("app: cart requires the product catalog or an authoritative price resolver")
		}
		cartPricing, err = catalogCartPricing(cfg.CartCurrency)
		if err != nil {
			return nil, err
		}
	}
	if resources[ResourceNotificationPreferences] && !supportsTransactions {
		return nil, fmt.Errorf("app: notification preferences require a transactional database data store")
	}
	if resources[ResourceNotification] && cfg.NotificationCenter == nil && !supportsTransactions {
		return nil, fmt.Errorf("app: default notification storage requires a transactional database data store")
	}
	tokens := cfg.Tokens
	if tokens == nil {
		tokens, err = hs256.New(cfg.JWTSecret)
		if err != nil {
			return nil, err
		}
	}
	if err = bond.Register(registry, jwt.Category, tokens); err != nil {
		return nil, err
	}
	if source, ok := tokens.(jwt.ClaimsProviderSource); ok {
		if err = bond.Register(registry, jwt.ClaimsCategory, source.ClaimsProvider()); err != nil {
			return nil, err
		}
	}
	passwords := cfg.Passwords
	if passwords == nil {
		passwords = bcrypt.Provider{}
	}
	if err = bond.Register(registry, password.Category, passwords); err != nil {
		return nil, err
	}
	twoFactor := cfg.TwoFactor
	if twoFactor == nil {
		twoFactor = totp.Provider{}
	}
	if err = bond.Register(registry, twofactor.Category, twoFactor); err != nil {
		return nil, err
	}
	translator := cfg.I18n
	if translator == nil {
		modules := []string{"resource", "user", "device", "resource-api-key", "body-parser"}
		resourceNames := make([]string, 0, len(resources))
		for resource, enabled := range resources {
			if enabled {
				resourceNames = append(resourceNames, string(resource))
			}
		}
		catalogs, err := locales.CatalogsForResources(resourceNames...)
		if err != nil {
			return nil, err
		}
		for _, catalog := range append(catalogs, cfg.LocaleCatalogs...) {
			if !slices.Contains(modules, catalog) {
				modules = append(modules, catalog)
			}
		}
		translator, err = locales.NewTranslator(modules...)
		if err != nil {
			return nil, err
		}
	}
	if err = bond.Register(registry, i18n.Category, translator); err != nil {
		return nil, err
	}
	templates, err := emailtemplates.New(registry)
	if err != nil {
		return nil, err
	}
	if err = templates.Register(cfg.EmailTemplates...); err != nil {
		return nil, err
	}
	if err = bond.Register(registry, emailtemplates.Category, templates); err != nil {
		return nil, err
	}
	if cfg.Logger != nil {
		if err = bond.Register(registry, logger.Category, cfg.Logger); err != nil {
			return nil, err
		}
	}
	if cfg.ErrorTracking != nil {
		if err = errortracking.SetProvider(registry, cfg.ErrorTracking); err != nil {
			return nil, err
		}
	}
	if cfg.Secrets != nil {
		if err = bond.Register(registry, secrets.Category, cfg.Secrets); err != nil {
			return nil, err
		}
	}
	if cfg.PushNotifications != nil {
		if err = bond.Register(registry, pushnotifications.Category, cfg.PushNotifications); err != nil {
			return nil, err
		}
	}
	if cfg.SMS != nil {
		if err = sms.SetProvider(registry, cfg.SMS); err != nil {
			return nil, err
		}
	}
	if cfg.Uploads != nil {
		if err = uploads.SetProvider(registry, cfg.Uploads); err != nil {
			return nil, err
		}
	}
	if cfg.Search != nil {
		if err = search.SetProvider(registry, cfg.Search); err != nil {
			return nil, err
		}
	}
	if cfg.Geolocation != nil {
		if err = geolocation.New(registry).SetProvider(cfg.Geolocation); err != nil {
			return nil, err
		}
	}
	if cfg.Weather != nil {
		if err = weather.SetProvider(registry, cfg.Weather); err != nil {
			return nil, err
		}
	}
	if cfg.Channel != nil {
		if err = channel.SetProvider(registry, cfg.Channel); err != nil {
			return nil, err
		}
	}
	for _, name := range slices.Sorted(maps.Keys(cfg.ChannelProviders)) {
		if err = channel.SetNamedProvider(registry, name, cfg.ChannelProviders[name]); err != nil {
			return nil, err
		}
	}
	if cfg.VideoRooms != nil {
		if err = videorooms.SetProvider(registry, cfg.VideoRooms); err != nil {
			return nil, err
		}
	}
	if cfg.Webhooks != nil {
		if err = webhook.SetProvider(registry, cfg.Webhooks); err != nil {
			return nil, err
		}
	}
	for _, name := range slices.Sorted(maps.Keys(cfg.DeployTargets)) {
		if err = deploytarget.SetProvider(registry, name, cfg.DeployTargets[name]); err != nil {
			return nil, err
		}
	}
	if cfg.Analytics != nil {
		if err = bond.Register(registry, analytics.Category, cfg.Analytics); err != nil {
			return nil, err
		}
	} else if cfg.AnalyticsMiddleware != nil {
		return nil, fmt.Errorf("app: request analytics requires an analytics provider")
	}
	reset := resetEmail{transport: cfg.Emails, from: cfg.EmailFrom, appName: cfg.AppName, translator: translator, log: cfg.Logger}
	if reset.appName == "" {
		reset.appName = "App"
	}
	if cfg.InboundEmail != nil {
		if err = bond.Register(registry, emailsinbound.Category, cfg.InboundEmail); err != nil {
			return nil, err
		}
	}
	if cfg.Emails != nil {
		if err = bond.Register(registry, emails.Category, cfg.Emails); err != nil {
			return nil, err
		}
		from, err := mail.ParseAddress(cfg.EmailFrom.Address)
		if err != nil || from.Address != cfg.EmailFrom.Address {
			return nil, fmt.Errorf("app: email transport requires a valid from address")
		}
		if cfg.PasswordResetOrigin != "" {
			origin, err := url.Parse(cfg.PasswordResetOrigin)
			if err != nil || origin.User != nil || origin.Hostname() == "" || origin.RawQuery != "" || origin.Fragment != "" ||
				(origin.Scheme != "https" && origin.Scheme != "http") || origin.Path != "" && origin.Path != "/" {
				return nil, fmt.Errorf("app: invalid password reset origin")
			}
			reset.origin = origin
		}
	}
	if err := activitycapture.Setup(registry, activitycapture.Config{}); err != nil {
		return nil, err
	}
	if transport, ok := bond.Get[emails.Transport](registry, emails.Category); ok {
		reset.transport = transport
	}
	s := store{db: cfg.Database, comments: resources[ResourceComment], paymentRecords: resources[ResourcePayment], paymentMethods: resources[ResourcePaymentMethod]}
	if err = s.migrate(ctx, resources, oauthConfigured, cfg.ResourceAccess); err != nil {
		// Driver errors may contain private server details.
		return nil, fmt.Errorf("app: database schema setup failed")
	}
	clock := cfg.Clock
	if clock == nil {
		clock = time.Now
	}
	if resources[ResourceUser] {
		s.devicesService = deviceresource.New(cfg.Database, clock, analytics.NewBondProxy(registry))
		if err = bond.Register(registry, deviceresource.Category, s.devicesService); err != nil {
			return nil, err
		}
	}
	limiter := cfg.RateLimiter
	if limiter == nil {
		limiter, err = memorylimit.New(memorylimit.Config{Capacity: 4096, Clock: clock})
		if err != nil {
			return nil, err
		}
	}
	if err = bond.Register(registry, ratelimit.Category, limiter); err != nil {
		return nil, err
	}
	var planCache *entitlements.PlanCache
	if resources[ResourceUser] && dataStore != nil {
		if cfg.EntitlementCache.Clock == nil {
			cfg.EntitlementCache.Clock = clock
		}
		planCache, err = entitlements.NewPlanCache(loadEntitlementPlan(dataStore), cfg.EntitlementCache)
		if err != nil {
			return nil, err
		}
		if err = entitlements.SetPlanCache(registry, planCache); err != nil {
			return nil, err
		}
	}
	authScheme := cfg.AuthScheme
	if authScheme == "" {
		authScheme = os.Getenv("AUTH_SCHEME")
	}
	if value, valid := userresource.NormalizeAuthScheme(authScheme); valid {
		authScheme = value
	} else {
		logger.NewBondProxy(registry, nil).Log(ctx, logger.Warn, "Invalid Authorization scheme, using Bearer")
		authScheme = userresource.DefaultAuthScheme
	}
	var cookieSessions *bool
	if cfg.AllowCookieSession != nil {
		allowed := *cfg.AllowCookieSession
		cookieSessions = &allowed
	}
	refreshAge := cfg.SessionRefreshAfter
	if refreshAge == 0 {
		refreshAge = 30 * time.Minute
	}
	h := handlers{
		store: s, registry: registry, clock: clock, reset: reset, billing: billing, planCache: planCache, bookmarks: bookmark.New(dataStore, clock),
		addresses: address.New(transactionalStore, clock), follows: follow.New(dataStore, clock),
		passwords: passwords, limiter: accountLimiter{provider: limiter, log: cfg.Logger, config: cfg.AuthRateLimits},
		auth: sessions{store: s, tokens: tokens, clock: clock, origins: policy, scheme: authScheme, useCookies: cookieSessions,
			secure: cfg.SecureCookies, partitioned: cfg.PartitionedCookies, refreshAge: refreshAge, refreshPolicy: cfg.ShouldRefreshSession},
	}
	var accounts *accountManager
	if resources[ResourceUser] {
		accounts = &accountManager{store: s, auth: h.auth, registry: registry, passwords: passwords, clock: clock}
		if dataStore != nil {
			accounts.provision, err = userresource.NewProvisioner(dataStore, passwords, userresource.ProvisionConfig{Clock: clock})
			if err != nil {
				return nil, err
			}
		}
		h.accounts = accounts
	}
	if resources[ResourceFeatureFlag] {
		h.featureFlags = featureflag.New(dataStore, clock)
	}
	if resources[ResourceAIModels] {
		h.aiModels, err = modelCatalogHandler(h.auth, registry, cfg.ChatProvider, clock)
		if err != nil {
			return nil, err
		}
	}
	if resources[ResourceProject] {
		h.projects = project.New(transactionalStore, clock)
		cfg.TagOwners = registerProjectOwner(cfg.TagOwners, h.projects.Owns)
		cfg.VersionOwners = registerProjectOwner(cfg.VersionOwners, h.projects.Owns)
		cfg.TrashOwners = registerProjectOwner(cfg.TrashOwners, h.projects.Owns)
	}
	if resources[ResourceProduct] {
		h.products = product.New(transactionalStore, cfg.Permissions, clock)
	}
	if resources[ResourceCart] {
		h.carts, err = cart.New(transactionalStore, cartPricing, clock)
		if err != nil {
			return nil, err
		}
	}
	if resources[ResourceInventory] {
		h.inventory = inventory.New(transactionalStore, cfg.Permissions, clock)
	}
	if resources[ResourceMessage] {
		h.directMessages = message.New(transactionalStore, cfg.Database, realtimeService, clock)
		if err = h.directMessages.ProtectRooms(realtimeService); err != nil {
			return nil, err
		}
	}
	if resources[ResourceOrder] {
		h.orders, err = newOrderService(cfg, transactionalStore, orderPricing, clock)
		if err != nil {
			return nil, err
		}
	}
	if resources[ResourcePaymentMethod] {
		h.paymentMethods = paymentmethod.New(transactionalStore, cardProvider, clock)
	}
	if resources[ResourceArticle] {
		var articleSearch search.Provider
		if search.HasProvider(registry) {
			articleSearch = search.NewService(registry)
		}
		h.articles = article.New(transactionalStore, article.Options{
			Follows: resources[ResourceFollow], Reactions: resources[ResourceReaction], Comments: resources[ResourceComment], Clock: clock, Search: articleSearch,
		})
		h.articleWire = cfg.ArticleWire
	}
	if resources[ResourceActivityFeed] {
		h.activities = activityfeed.New(transactionalStore, clock)
	}
	if resources[ResourceStreak] {
		h.streaks, err = streak.New(transactionalStore, clock)
		if err != nil {
			return nil, err
		}
		if cfg.StreakRules != nil {
			if err = streak.SetConfigResolver(registry, cfg.StreakRules); err != nil {
				return nil, err
			}
		}
		if err = bond.Register(registry, streak.Category, h.streaks); err != nil {
			return nil, err
		}
	}
	if resources[ResourceReputation] {
		h.reputation, err = reputation.New(reputation.Config{Store: transactionalStore, Thresholds: cfg.ReputationThresholds, Clock: clock})
		if err != nil {
			return nil, err
		}
		if err = bond.Register(registry, reputation.Category, h.reputation); err != nil {
			return nil, err
		}
	}
	if resources[ResourceWikiPage] {
		h.wikiPages, err = wikipage.New(transactionalStore, cfg.WikiPageSearch, clock)
		if err != nil {
			return nil, err
		}
		if err = bond.Register(registry, wikipage.Category, h.wikiPages); err != nil {
			return nil, err
		}
	}
	if resources[ResourceWorkspace] {
		h.workspaces = workspace.New(transactionalStore, clock)
	}
	if resources[ResourceMeeting] {
		h.meetings = meeting.New(transactionalStore, clock)
	}
	if resources[ResourceEventType] {
		h.eventTypes = eventtype.New(transactionalStore, clock)
	}
	if resources[ResourceBooking] {
		h.bookings = booking.New(transactionalStore, clock)
	}
	if resources[ResourceRoomType] {
		h.roomTypes = roomtype.New(dataStore, cfg.Permissions, clock)
	}
	if resources[ResourceProperty] {
		h.properties = property.New(transactionalStore, clock)
	}
	if resources[ResourceJournalEntry] {
		h.journal = journal.New(transactionalStore, cfg.Encryption, clock)
	}
	if resources[ResourceCourse] {
		catalog, err := course.New(dataStore, clock)
		if err != nil {
			return nil, err
		}
		if err := bond.Register(registry, course.Category, catalog); err != nil {
			return nil, err
		}
	}
	if resources[ResourceGrade] {
		h.grades, err = grade.New(transactionalStore, cfg.Permissions, clock)
		if err != nil {
			return nil, err
		}
	}
	if resources[ResourceReadings] {
		h.readings, err = readings.New(transactionalStore, cfg.Database, clock)
		if err != nil {
			return nil, err
		}
	}
	if resources[ResourceFirmware] {
		h.firmware, err = firmware.New(transactionalStore, cfg.FirmwareInventory, realtimeService, clock)
		if err != nil {
			return nil, err
		}
		h.firmwareDeviceAuth = cfg.FirmwareDeviceAuth
	}
	if resources[ResourceMedication] {
		h.medications, err = medication.New(transactionalStore, cfg.Database, clock)
		if err != nil {
			return nil, err
		}
	}
	if resources[ResourceShare] {
		h.shares, err = share.New(transactionalStore, resource.NewAccess(cfg.ShareOwners), cfg.ShareTeams, clock)
		if err != nil {
			return nil, err
		}
		if err := bond.Register(registry, share.Category, h.shares); err != nil {
			return nil, err
		}
	}
	if resources[ResourceTemplate] {
		h.templates, err = template.New(transactionalStore, clock)
		if err != nil {
			return nil, err
		}
		if err := bond.Register(registry, template.Category, h.templates); err != nil {
			return nil, err
		}
	}
	if resources[ResourceInvoice] {
		h.invoices, err = invoice.New(transactionalStore, clock)
		if err != nil {
			return nil, err
		}
		if err := bond.Register(registry, invoice.Category, h.invoices); err != nil {
			return nil, err
		}
	}
	if resources[ResourceAIConversation] {
		chat, _ := ai.GetProvider(registry)
		h.conversations, err = aiconversation.New(transactionalStore, chat, cfg.ConversationModels, cfg.Analytics, clock)
		if err != nil {
			return nil, err
		}
		if err := bond.Register(registry, aiconversation.Category, h.conversations); err != nil {
			return nil, err
		}
	}
	if resources[ResourceReaction] || resources[ResourceComment] || resources[ResourceReview] {
		access := parentAccess(cfg.ResourceAccess, resources)
		if resources[ResourceReaction] {
			h.reactions = reaction.New(transactionalStore, access, clock)
		}
		if resources[ResourceComment] {
			h.comments = comment.New(transactionalStore, access, true, clock)
			h.allowGuestComments = cfg.AllowGuestComments
		}
		if resources[ResourceReview] {
			h.reviews = review.New(transactionalStore, access, clock)
		}
	}
	if resources[ResourceTag] {
		h.tags = tag.New(tag.Config{Store: dataStore, Database: cfg.Database, Permissions: cfg.Permissions, Owners: cfg.TagOwners, Clock: clock})
		if err := bond.Register(registry, tag.Category, h.tags); err != nil {
			return nil, err
		}
	}
	if resources[ResourceTask] {
		h.tasks = task.New(transactionalStore, clock)
	}
	if resources[ResourceThread] {
		h.threads = thread.New(transactionalStore, cfg.Database, clock)
	}
	if resources[ResourceForumThread] {
		h.forum, h.forumPath = forumthread.New(transactionalStore, cfg.Permissions, clock), forumPath
	}
	if resources[ResourceSubscriber] {
		h.subscribers = subscriber.New(transactionalStore, cfg.Permissions, clock)
	}
	if resources[ResourceStatusPage] {
		h.statusPage = statuspage.New(dataStore, cfg.Database, cfg.Permissions, clock).WithAdminClaims(cfg.StatusPageAdminClaims)
	}
	if resources[ResourceVersionHistory] {
		h.versions = versionhistory.New(dataStore, cfg.VersionOwners, clock)
		if cfg.VersionHistoryAdmin {
			h.versionHistoryAdmin = cfg.Permissions
		}
		if err := bond.Register(registry, versionhistory.Category, h.versions); err != nil {
			return nil, err
		}
	}
	if resources[ResourceTrash] {
		h.trash = trash.New(transactionalStore, cfg.TrashOwners, cfg.TrashRestore, clock)
		if cfg.TrashAdmin {
			h.trashAdmin = cfg.Permissions
		}
		if err := bond.Register(registry, trash.Category, h.trash); err != nil {
			return nil, err
		}
	}
	h.notifications = cfg.NotificationCenter
	if resources[ResourceNotification] && h.notifications == nil {
		h.notifications, err = notificationdb.Open(ctx, cfg.Database, notificationdb.Config{Store: transactionalStore, Clock: clock})
		if err != nil {
			return nil, fmt.Errorf("app: notification schema setup failed")
		}
	}
	if h.notifications != nil {
		if err = bond.Register(registry, notificationcenter.Category, h.notifications); err != nil {
			return nil, err
		}
	}
	if resources[ResourceNotificationPreferences] {
		h.notificationPreferences = notificationpreferences.New(transactionalStore, clock)
	}
	if oauthConfigured {
		h.oauth = oauthConfig{registry: registry, appOrigin: origin, revokeAPI: resources[ResourceAPIKey]}
	}
	if resources[ResourceAPIKey] {
		h.apiKeys = apikey.New(apiKeyStore(s), clock)
		if err = bond.Register(registry, apikey.Category, h.apiKeys); err != nil {
			return nil, err
		}
	}
	if resources[ResourceDeviceAuthToken] {
		h.deviceTokens = deviceauthtoken.New(deviceTokenStore(s), clock)
		if err = bond.Register(registry, deviceauthtoken.Category, h.deviceTokens); err != nil {
			return nil, err
		}
	}
	if err := registry.Validate(); err != nil {
		return nil, err
	}
	secretSettings := secrets.New(registry)
	if declared, ok := cfg.Decisions.(interface{ SecretDefinitions() []secrets.Definition }); ok {
		if err := secretSettings.Register(declared.SecretDefinitions()...); err != nil {
			return nil, err
		}
	}
	var billingHTTP http.Handler
	if cfg.BillingTiers != nil {
		billingHTTP, err = h.newBillingRoutes(cfg, secretSettings)
		if err != nil {
			return nil, err
		}
	}
	if h.paymentMethods != nil {
		if err := secretSettings.Register(paymentmethod.SecretDefinitions()...); err != nil {
			return nil, err
		}
	}
	router := chiserver.NewRouter()
	router.Use(httpmiddleware.TranslateErrors(translator))
	if cfg.Logger != nil {
		router.Use(httpmiddleware.RequestLog(cfg.Logger))
	}
	var metrics *requestanalytics.Middleware
	if cfg.AnalyticsMiddleware != nil || (accounts != nil || billing != nil || h.projects != nil || h.statusPage != nil) && cfg.Analytics != nil {
		var opts requestanalytics.Config
		if cfg.AnalyticsMiddleware != nil {
			opts = *cfg.AnalyticsMiddleware
		}
		if opts.Logger == nil {
			opts.Logger = cfg.Logger
		}
		if h.shares != nil && opts.IncludeRequestPath {
			opts.RoutePatternPrefixes = append(slices.Clone(opts.RoutePatternPrefixes), shareLinkResolvePath, "/api"+shareLinkResolvePath)
		}
		metrics, err = requestanalytics.New(cfg.Analytics, opts)
		if err != nil {
			return nil, err
		}
		h.resourceEvents = metrics
		if accounts != nil {
			accounts.events = metrics
		}
		if billing != nil {
			billing.ledger.events = metrics
		}
		if cfg.AnalyticsMiddleware != nil {
			router.Use(metrics.Wrap)
		}
	}
	router.Use(policy.Wrap)
	router.NotFound(func(w http.ResponseWriter, _ *http.Request) {
		httpmiddleware.WriteError(w, http.StatusNotFound, "resource.error.notFound", "Not found.")
	})
	router.Get("/health/live", h.live)
	router.Get("/health/ready", h.ready)
	router.Group(func(r chi.Router) { h.mount(r, resources) })
	router.Route("/api", func(r chi.Router) {
		h.mount(r, resources)
		if resources[ResourceUser] && h.oauth.registry != nil {
			r.Post("/users/oauth/{provider}/callback", h.limiter.wrap("oauth-login", 60, h.oauthFormPost))
		}
		if billingHTTP != nil {
			r.Mount("/billing", http.StripPrefix("/api/billing", billingHTTP))
		}
	})
	application := &Application{handler: router, pool: cfg.Database, bonds: registry, secrets: secretSettings, realtime: realtimeService, metrics: metrics, accounts: h.accounts}
	if resources[ResourceUser] {
		application.sessions = &h.auth
	}
	if resources[ResourceUser] && resources[ResourceDevice] {
		application.accountRoutes = func(router chi.Router) {
			router.With(httpmiddleware.TranslateErrors(translator)).Group(func(accounts chi.Router) {
				h.mountAccountResources(accounts, resources, true)
			})
		}
	}
	return application, nil
}

// Registry returns the app's provider registry.
func (a *Application) Registry() *bond.Registry { return a.bonds }

// Secrets returns the application's configuration service and registered definitions.
func (a *Application) Secrets() *secrets.Service { return a.secrets }

// Realtime exposes the application's room service and transport registration.
func (a *Application) Realtime() *realtime.Service { return a.realtime }

// Accounts exposes custom sign-up, sign-in, password and session calls when
// the user resource is mounted.
func (a *Application) Accounts() userresource.AccountService { return a.accounts }

// AuthenticateAccount verifies the request's active cookie or header session.
// Transport adapters can use the returned user and device to scope subscriptions.
func (a *Application) AuthenticateAccount(r *http.Request) (userresource.AuthenticatedUser, bool) {
	if a.sessions == nil {
		return userresource.AuthenticatedUser{}, false
	}
	session, ok := a.sessions.authenticate(r)
	if !ok {
		return userresource.AuthenticatedUser{}, false
	}
	return session.authenticatedUser(), true
}

// RequireAccount protects custom routes with the same session middleware as
// the built-in user resource.
func (a *Application) RequireAccount(next func(http.ResponseWriter, *http.Request, userresource.AuthenticatedUser)) http.HandlerFunc {
	if a.sessions == nil {
		return func(w http.ResponseWriter, _ *http.Request) { unauthorized(w) }
	}
	return a.sessions.require(func(w http.ResponseWriter, r *http.Request, session identity) {
		next(w, r, session.authenticatedUser())
	})
}

// Close drains queued analytics and releases the pool. Callers manage the
// lifecycle of any analytics provider shared with the app.
func (a *Application) Close() error {
	if a.metrics == nil {
		return a.pool.Close()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return errors.Join(a.metrics.Shutdown(ctx), a.pool.Close())
}

// ServeHTTP serves a Molecule route.
func (a *Application) ServeHTTP(w http.ResponseWriter, r *http.Request) { a.handler.ServeHTTP(w, r) }

func registerProjectOwner(configured map[string]resourcewire.OwnerResolver, owner resourcewire.OwnerResolver) map[string]resourcewire.OwnerResolver {
	owners := map[string]resourcewire.OwnerResolver{"project": owner, "projects": owner}
	maps.Copy(owners, configured)
	return owners
}

func selectResources(requested []Resource) (map[Resource]bool, error) {
	if requested == nil {
		requested = []Resource{ResourceUser, ResourceDevice, ResourceDeviceAuthToken, ResourceAPIKey}
	}
	selected := make(map[Resource]bool, len(requested))
	for _, resource := range requested {
		switch resource {
		case ResourceUser, ResourceDevice, ResourceDeviceAuthToken, ResourceAPIKey, ResourceBookmark, ResourceAddress, ResourceBooking,
			ResourceFollow, ResourceFeatureFlag, ResourceFirmware, ResourceNotification, ResourceNotificationPreferences, ResourceTag, ResourceGrade, ResourceReadings, ResourceMedication, ResourceShare, ResourceTemplate,
			ResourceVersionHistory, ResourceTrash, ResourceProject, ResourceAIConversation, ResourceAIModels, ResourceProperty, ResourceTask, ResourceSubscriber, ResourceStatusPage, ResourceJournalEntry, ResourceCourse,
			ResourceProduct, ResourceCart, ResourceInventory, ResourceInvoice, ResourceOrder, ResourcePayment, ResourcePaymentMethod, ResourceReaction, ResourceComment, ResourceThread, ResourceForumThread, ResourceMessage, ResourceArticle, ResourceActivityFeed, ResourceReputation, ResourceWikiPage, ResourceStreak, ResourceReview, ResourceWorkspace, ResourceMeeting, ResourceEventType, ResourceRoomType:
			selected[resource] = true
		default:
			return nil, fmt.Errorf("app: unknown resource %q", resource)
		}
	}
	if !selected[ResourceUser] && (selected[ResourceDevice] || selected[ResourceAPIKey] || selected[ResourceBookmark] || selected[ResourceAIModels] ||
		selected[ResourceAddress] || selected[ResourceArticle] || selected[ResourceBooking] || selected[ResourceActivityFeed] || selected[ResourceReputation] || selected[ResourceWikiPage] || selected[ResourceStreak] || selected[ResourceFollow] || selected[ResourceFeatureFlag] ||
		selected[ResourceNotification] || selected[ResourceNotificationPreferences] || selected[ResourceTag] || selected[ResourceGrade] || selected[ResourceReadings] || selected[ResourceFirmware] || selected[ResourceMedication] || selected[ResourceShare] || selected[ResourceTemplate] ||
		selected[ResourceVersionHistory] || selected[ResourceTrash] || selected[ResourceProject] || selected[ResourceProperty] || selected[ResourceTask] || selected[ResourceJournalEntry] ||
		selected[ResourceSubscriber] || selected[ResourceStatusPage] || selected[ResourceProduct] || selected[ResourceCart] ||
		selected[ResourceInventory] || selected[ResourceInvoice] || selected[ResourceOrder] || selected[ResourcePayment] || selected[ResourcePaymentMethod] || selected[ResourceReaction] || selected[ResourceComment] || selected[ResourceThread] || selected[ResourceForumThread] || selected[ResourceMessage] || selected[ResourceReview] || selected[ResourceWorkspace] || selected[ResourceMeeting] || selected[ResourceEventType] || selected[ResourceRoomType]) ||
		selected[ResourceDeviceAuthToken] && !selected[ResourceDevice] {
		return nil, fmt.Errorf("app: selected resources require user and device dependencies")
	}
	if selected[ResourceAIConversation] && !selected[ResourceProject] {
		return nil, fmt.Errorf("app: AI conversations require the project resource")
	}
	return selected, nil
}

type handlers struct {
	registry                *bond.Registry
	store                   store
	accounts                userresource.AccountService
	auth                    sessions
	clock                   func() time.Time
	limiter                 accountLimiter
	passwords               password.Provider
	bookmarks               *bookmark.Service
	aiModels                http.HandlerFunc
	addresses               *address.Service
	articles                *article.Service
	articleWire             resource.HandlerOptions
	activities              *activityfeed.Service
	follows                 *follow.Service
	featureFlags            *featureflag.Service
	notifications           notificationcenter.Provider
	notificationPreferences *notificationpreferences.Service
	projects                *project.Service
	reactions               *reaction.Service
	reputation              *reputation.Service
	reviews                 *review.Service
	streaks                 *streak.Service
	wikiPages               *wikipage.Service
	workspaces              *workspace.Service
	meetings                *meeting.Service
	eventTypes              *eventtype.Service
	bookings                *booking.Service
	roomTypes               *roomtype.Catalog
	properties              *property.Catalog
	journal                 *journal.Service
	grades                  *grade.Catalog
	readings                *readings.Service
	firmware                *firmware.Service
	firmwareDeviceAuth      func(*http.Request) (firmware.DeviceIdentity, error)
	medications             *medication.Service
	shares                  *share.Service
	templates               *template.Service
	invoices                *invoice.Service
	conversations           *aiconversation.Service
	comments                *comment.Service
	allowGuestComments      bool
	products                *product.Catalog
	carts                   *cart.Service
	inventory               *inventory.Service
	orders                  *order.Service
	paymentMethods          *paymentmethod.Service
	billing                 *userBilling
	planCache               *entitlements.PlanCache
	statusPage              *statuspage.Page
	subscribers             *subscriber.Service
	resourceEvents          *requestanalytics.Middleware
	tags                    *tag.Service
	tasks                   *task.Service
	threads                 *thread.Service
	directMessages          *message.Service
	forum                   *forumthread.Service
	forumPath               string
	versions                *versionhistory.Service
	versionHistoryAdmin     permissions.Provider
	trash                   *trash.Service
	trashAdmin              permissions.Provider
	reset                   resetEmail
	apiKeys                 *apikey.Service
	deviceTokens            *deviceauthtoken.Service
	oauth                   oauthConfig
}

func (h handlers) mountAccountResources(r chi.Router, resources map[Resource]bool, portable bool) {
	h.auth.honoContract = portable
	if resources[ResourceUser] {
		r.Post("/users", h.limiter.wrapAuth("signup", 10, 10, extractLoginAccountKeys, h.signUp))
		r.Post("/users/log-in", h.limiter.wrapAuth("login", 30, 10, extractLoginAccountKeys, h.logIn))
		if portable || h.oauth.registry != nil {
			r.Get("/users/oauth/{provider}", h.limiter.wrap("oauth-authorize", 60, h.oauthAuthorize))
			r.Post("/users/log-in/oauth", h.limiter.wrap("oauth-login", 60, h.logInOAuth))
		}
		r.Post("/users/logout", h.auth.require(h.logOut))
		r.Get("/users/me", h.auth.require(h.readSelf))
		r.Get("/users/{id}", h.auth.self(h.readUser))
		r.Patch("/users/{id}", h.auth.self(h.limiter.wrapEmailChange(h.updateUser)))
		r.Delete("/users/{id}", h.auth.self(h.deleteUser))
		updatePassword := h.auth.self(h.limiter.wrapSelf("password", 10, 10, h.updatePassword))
		r.Patch("/users/{id}/password", updatePassword)
		r.Post("/users/{id}/password", updatePassword)
		r.Post("/users/{id}/verify-two-factor", h.auth.self(h.limiter.wrapSelf("totp", 10, 5, h.twoFactor)))
		if h.billing != nil {
			h.mountUserBilling(r)
		} else if portable {
			h.mountPortableBillingFallbacks(r)
		}
		r.Post("/users/forgot-password", h.limiter.wrapAuth("forgot-password", 10, 10, extractEmailAccountKeys, h.forgotPassword))
		r.Post("/users/reset-password", h.limiter.wrap("reset-password", 10, h.resetPassword))
	}
	if resources[ResourceDevice] {
		r.Get("/devices/push/public-key", h.devicePushPublicKey)
		r.Get("/devices", h.auth.require(h.listDevices))
		r.Get("/devices/{id}", h.auth.require(h.readDevice))
		r.Patch("/devices/{id}", h.auth.require(h.updateDevice))
		r.Delete("/devices/{id}", h.auth.require(h.deleteDevice))
	}
}

func (h handlers) mount(r chi.Router, resources map[Resource]bool) {
	h.mountAccountResources(r, resources, false)
	if resources[ResourceBookmark] {
		r.Post("/bookmarks", h.auth.require(h.createBookmark))
		r.Get("/bookmarks", h.auth.require(h.listBookmarks))
		r.Get("/bookmarks/folders", h.auth.require(h.bookmarkFolders))
		r.Get("/bookmarks/check/{resourceType}/{resourceId}", h.auth.require(h.checkBookmark))
		r.Delete("/bookmarks/{resourceType}/{resourceId}", h.auth.require(h.deleteBookmark))
	}
	if resources[ResourceAddress] {
		r.Post("/addresses", h.auth.require(h.createAddress))
		r.Get("/addresses", h.auth.require(h.listAddresses))
		r.Get("/addresses/{id}", h.auth.require(h.readAddress))
		r.Patch("/addresses/{id}", h.auth.require(h.updateAddress))
		r.Post("/addresses/{id}/default", h.auth.require(h.defaultAddress))
		r.Delete("/addresses/{id}", h.auth.require(h.deleteAddress))
	}
	if resources[ResourceFollow] {
		r.Post("/follow/{targetType}/{targetID}", h.auth.require(h.followTarget))
		r.Delete("/follow/{targetType}/{targetID}", h.auth.require(h.unfollowTarget))
		r.Get("/{targetType}/{targetID}/followers", h.listFollowers)
		r.Get("/following", h.auth.require(h.listFollowing))
		r.Get("/follow/check/{targetType}/{targetID}", h.auth.require(h.checkFollowing))
	}
	if resources[ResourceFeatureFlag] {
		r.Route("/flags", h.mountFeatureFlags)
	}
	if resources[ResourceProject] {
		h.mountProjects(r)
	}
	if resources[ResourceReaction] {
		h.mountReactions(r)
	}
	if resources[ResourceReputation] {
		h.mountReputation(r)
	}
	if resources[ResourceReview] {
		h.mountReviews(r)
	}
	if resources[ResourceStreak] {
		h.mountStreaks(r)
	}
	if resources[ResourceWikiPage] {
		h.mountWikiPages(r)
	}
	if resources[ResourceWorkspace] {
		h.mountWorkspaces(r)
	}
	if resources[ResourceMeeting] {
		h.mountMeetings(r)
	}
	if resources[ResourceEventType] {
		h.mountEventTypes(r)
	}
	if resources[ResourceBooking] {
		h.mountBookings(r)
	}
	if resources[ResourceRoomType] {
		h.mountRoomTypes(r)
	}
	if resources[ResourceProperty] {
		h.mountProperties(r)
	}
	if resources[ResourceJournalEntry] {
		h.mountJournal(r)
	}
	if resources[ResourceGrade] {
		h.mountGrades(r)
	}
	if resources[ResourceReadings] {
		h.mountReadings(r)
	}
	if resources[ResourceFirmware] {
		h.mountFirmware(r)
	}
	if resources[ResourceMedication] {
		h.mountMedications(r)
	}
	if resources[ResourceShare] {
		h.mountShares(r)
	}
	if resources[ResourceTemplate] {
		h.mountTemplates(r)
	}
	if resources[ResourceInvoice] {
		h.mountInvoices(r)
	}
	if resources[ResourceAIConversation] {
		h.mountConversations(r)
	}
	if resources[ResourceAIModels] {
		r.Get("/ai/models", h.aiModels)
	}
	if resources[ResourceArticle] {
		h.mountArticles(r, resources)
	}
	if resources[ResourceActivityFeed] {
		h.mountActivityFeed(r)
	}
	if resources[ResourceComment] {
		h.mountComments(r)
	}
	if resources[ResourceProduct] {
		h.mountProducts(r)
	}
	if resources[ResourceCart] {
		h.mountCart(r)
	}
	if resources[ResourceInventory] {
		h.mountInventory(r)
	}
	if resources[ResourceOrder] {
		h.mountOrders(r)
	}
	if resources[ResourcePaymentMethod] {
		h.mountPaymentMethods(r)
	}
	if resources[ResourceTag] {
		r.Route("/tags", h.mountTags)
		r.Post("/{resourceType}/{resourceId}/tags", h.auth.require(h.attachTag))
		r.Delete("/{resourceType}/{resourceId}/tags/{tagID}", h.auth.require(h.detachTag))
	}
	if resources[ResourceTask] {
		h.mountTasks(r)
	}
	if resources[ResourceThread] {
		h.mountThreads(r)
	}
	if resources[ResourceMessage] {
		h.mountDirectMessages(r)
	}
	if resources[ResourceForumThread] {
		h.mountForumThreads(r)
	}
	if resources[ResourceSubscriber] {
		h.mountSubscribers(r)
	}
	if resources[ResourceStatusPage] {
		h.mountStatusPage(r)
	}
	if resources[ResourceVersionHistory] {
		h.mountVersions(r)
	}
	if resources[ResourceTrash] {
		h.mountTrash(r)
	}
	if resources[ResourceNotification] {
		r.Route("/notifications", h.mountNotifications)
	}
	if resources[ResourceNotificationPreferences] {
		r.Get("/me/notification-preferences", h.auth.require(h.getNotificationTypePreferences))
		r.Put("/me/notification-preferences", h.auth.require(h.updateNotificationTypePreferences))
	}
	if resources[ResourceAPIKey] {
		r.Get("/api-keys", h.auth.require(h.listKeys))
		r.Post("/api-keys", h.auth.require(h.createKey))
		r.Delete("/api-keys/{id}", h.auth.require(h.deleteKey))
		r.Post("/api-keys/{id}/rotate", h.auth.require(h.rotateKey))
	}
	if resources[ResourceDeviceAuthToken] {
		r.Get("/devices/{id}/auth-tokens", h.auth.require(h.listDeviceTokens))
		r.Post("/devices/{id}/auth-tokens", h.auth.require(h.createDeviceToken))
		r.Delete("/devices/{id}/auth-tokens/{tokenID}", h.auth.require(h.revokeDeviceToken))
		r.Post("/devices/{id}/auth-tokens/{tokenID}/rotate", h.auth.require(h.rotateDeviceToken))
	}
}

func (h handlers) live(w http.ResponseWriter, _ *http.Request) {
	httpmiddleware.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h handlers) ready(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := h.store.db.Ping(ctx); err != nil {
		httpmiddleware.WriteJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable"})
		return
	}
	h.live(w, r)
}
