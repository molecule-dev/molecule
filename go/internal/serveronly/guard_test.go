//go:build !js

package serveronly

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestBrowserImportGuard(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is required to run the JavaScript WebAssembly fixture")
	}
	const secretsBonds = "bonds/secrets/"
	for _, module := range []struct{ name, path string }{
		{"ai", "core/ai"}, {"ai-tools", "core/aitools"}, {"payments", "core/payments"},
		{"ai-agents-llm", "bonds/aiagents/llm"},
		{"payments-stripe", "bonds/payments/stripe"},
		{"payments-paypal", "bonds/payments/paypal"},
		{"payments-capture", "bonds/payments/capture"},
		{"payments-revenuecat", "bonds/payments/revenuecat"},
		{"kyc-stripe-identity", "bonds/kyc/stripeidentity"},
		{"deploy-target-s3", "bonds/deploytarget/s3"},
		{"deploy-rollout-default", "bonds/deployrollout/defaultrollout"},
		{"deploy-rollout-fly", "bonds/deployrollout/fly"},
		{"uploads-encrypted", "bonds/uploads/encrypted"},
		{"uploads-mirror", "bonds/uploads/mirror"},
		{"realtime-yjs", "bonds/realtime/yjs"},
		{"external-auth-supabase", "bonds/externalauth/supabase"},
		{"esign-hellosign", "bonds/esign/hellosign"},
		{"content-moderation", "core/moderation"},
		{"templating-handlebars", "bonds/templating/handlebars"},
		{"templating-mjml", "bonds/templating/mjml"},
		{"database-sqlite", "bonds/database/sqlite"}, {"database-postgresql", "bonds/database/postgresql"},
		{"database-mysql", "bonds/database/mysql"},
		{"database-duckdb", "bonds/database/duckdb"},
		{"database-motherduck", "bonds/database/motherduck"},
		{"project-archive-external-state-sqlite", "bonds/projectarchive/sqlite"},
		{"database-d1", "bonds/database/d1"},
		{"database-pglite", "bonds/database/pglite"},
		{"reporting-database", "bonds/reporting/database"},
		{"database-remote", "utilities/databaseremote"},
		{"code-sandbox", "core/codesandbox"},
		{"code-sandbox-e2b", "bonds/codesandbox/e2b"},
		{"notifications-preferences", "resources/notificationpreferences"}, {"reputation", "resources/reputation"},
		{"resource", "infrastructure/resource"},
		{"resource-notification", "resources/notification"},
		{"resource-workspace", "resources/workspace"},
		{"resource-medication", "resources/medication"},
		{"resource-project", "resources/project"},
		{"resource-user", "resources/user"},
		{"resource-ai-conversation", "resources/aiconversation"},
		{"resource-meeting", "resources/meeting"},
		{"resource-forum-thread", "resources/forumthread"},
		{"resource-article", "resources/article"},
		{"resource-comment", "resources/comment"},
		{"resource-inventory", "resources/inventory"},
		{"resource-message", "resources/message"},
		{"resource-thread", "resources/thread"},
		{"resource-share", "resources/share"},
		{"resource-template", "resources/template"},
		{"resource-firmware", "resources/firmware"},
		{"resource-cart", "resources/cart"},
		{"resource-invoice", "resources/invoice"},
		{"resource-order", "resources/order"},
		{"resource-payment", "resources/payment"},
		{"resource-payment-method", "resources/paymentmethod"},
		{"resource-product", "resources/product"},
		{"resource-property", "resources/property"},
		{"canvas-render", "utilities/canvasrender"},
		{"notifications-slack", "bonds/notifications/slack"},
		{"ai-image-generation-molecule", "bonds/aiimage/molecule"},
		{"ai-summarization-molecule", "bonds/aisummary/molecule"},
		{"ai-speech-openai", "bonds/aispeech/openai"},
		{"ai-speech-whistle", "bonds/aispeech/whistle"},
		{"ai-translation-bergamot", "bonds/translation/bergamot"},
		{"compliance-gdpr", "bonds/compliance/gdpr"},
		{"ai-speech-elevenlabs", "bonds/aispeech/elevenlabs"},
		{"ai-video-generation-minimax", "bonds/aivideo/minimax"},
		{"ai-translation-molecule", "bonds/translation/molecule"},
		{"ai-translation-amazon", "bonds/translation/amazon"},
		{"ai-translation-deepl", "bonds/translation/deepl"},
		{"ai-translation-google", "bonds/translation/google"},
		{"ai-translation-madlad", "bonds/translation/madlad"},
		{"ai-local", "bonds/ai/opencompat"},
		{"content-moderation-molecule", "bonds/moderation/molecule"},
		{"web-search-molecule", "bonds/websearch/molecule"},
		{"resource-readings", "resources/readings"},
		{"resource-journal-entry", "resources/journal"},
		{"event-type", "resources/eventtype"},
		{"status-page", "resources/statuspage"},
		{"cache-memory", "bonds/cache/memory"},
		{"cache-memcached", "bonds/cache/memcached"},
		{"cache-redis", "bonds/cache/redis"},
		{"queue-redis", "bonds/queue/redis"},
		{"cron-bullmq", "bonds/cron/bullmq"},
		{"rate-limit-redis", "bonds/ratelimit/redis"},
		{"rate-limit-memory", "bonds/ratelimit/memory"},
		{"emails-capture", "bonds/emails/capture"},
		{"emails-sendmail", "bonds/emails/sendmail"},
		{"emails-resend", "bonds/emails/resend"},
		{"oauth-discord", "bonds/oauth/discord"},
		{"oauth-facebook", "bonds/oauth/facebook"},
		{"oauth-google", "bonds/oauth/google"},
		{"oauth-linkedin", "bonds/oauth/linkedin"},
		{"oauth-microsoft", "bonds/oauth/microsoft"},
		{"oauth-slack", "bonds/oauth/slack"},
		{"oauth-twitter", "bonds/oauth/twitter"},
		{"emails-sendgrid", "bonds/emails/sendgrid"},
		{"emails-mailgun", "bonds/emails/mailgun"},
		{"emails-ses", "bonds/emails/ses"},
		{"emails-inbound-ses", "bonds/emailsinbound/ses"},
		{"emails-inbound-mailgun", "bonds/emailsinbound/mailgun"},
		{"emails-inbound-agentmail", "bonds/emailsinbound/agentmail"},
		{"sms-capture", "bonds/sms/capture"}, {"push-capture", "bonds/pushnotifications/capture"},
		{"sms-vonage", "bonds/sms/vonage"},
		{"sms-twilio", "bonds/sms/twilio"},
		{"shipping-shippo", "bonds/shipping/shippo"},
		{"shipping-easypost", "bonds/shipping/easypost"},
		{"push-notifications-web-push", "bonds/pushnotifications/webpush"},
		{"push-notifications-molecule", "bonds/pushnotifications/molecule"},
		{"channel-capture", "bonds/channel/capture"}, {"webhook-capture", "bonds/webhook/capture"},
		{"channel-slack", "bonds/channel/slack"},
		{"channel-messenger", "bonds/channel/messenger"}, {"channel-whatsapp", "bonds/channel/whatsapp"},
		{"webhook-http", "bonds/webhook/http"},
		{"webhook-queue", "bonds/webhook/queue"},
		{"logger-console", "bonds/logger/console"},
		{"logger-axiom", "bonds/logger/axiom"},
		{"logger-pino", "bonds/logger/pino"},
		{"logger-winston", "bonds/logger/winston"},
		{"error-tracking-sentry", "bonds/errortracking/sentry"},
		{"http-middleware", "middleware/httpmiddleware"},
		{"ai-document-extraction", "ai/documentextraction"},
		{"document-text-pdfjs", "bonds/documenttext/pdfjs"},
		{"document-text-molecule", "bonds/documenttext/molecule"},
		{"image-molecule", "bonds/image/molecule"},
		{"ocr-molecule", "bonds/ocr/molecule"},
		{"pdf-molecule", "bonds/pdf/molecule"},
		{"pdf-pdfkit", "bonds/pdf/pdfkit"},
		{"pdf-puppeteer", "bonds/pdf/puppeteer"},
		{"screenshots-molecule", "bonds/screenshots/molecule"},
		{"screenshots-puppeteer", "bonds/screenshots/puppeteer"},
		{"web-content-molecule", "bonds/webcontent/molecule"},
		{"ocr-tesseract", "bonds/ocr/tesseract"},
		{"ocr-textract", "bonds/ocr/textract"},
		{"ocr-llm", "bonds/ocr/llm"},
		{"ocr-teleocr", "bonds/ocr/teleocr"},
		{"model-hosting-docker", "bonds/modelhosting/docker"},
		{"model-hosting-cloud-run", "bonds/modelhosting/cloudrun"},
		{"model-hosting-koyeb", "bonds/modelhosting/koyeb"},
		{"model-hosting-modal", "bonds/modelhosting/modal"},
		{"model-hosting-runpod", "bonds/modelhosting/runpod"},
		{"content-moderation-openai", "bonds/moderation/openai"},
		{"ai-embeddings-openai", "bonds/embeddings/openai"},
		{"ai-embeddings-gemini", "bonds/embeddings/gemini"},
		{"ai-embeddings-molecule", "bonds/embeddings/molecule"},
		{"ai-embeddings-local", "bonds/embeddings/local"},
		{"ai-embeddings-embeddinggemma", "bonds/embeddings/embeddinggemma"},
		{"oauth-gitlab", "bonds/oauth/gitlab"},
		{"oauth-github", "bonds/oauth/github"},
		{"oauth-apple", "bonds/oauth/apple"},
		{"geolocation-molecule", "bonds/geolocation/molecule"},
		{"web-search-brave", "bonds/websearch/brave"},
		{"geolocation-mapbox", "bonds/geolocation/mapbox"},
		{"geolocation-google", "bonds/geolocation/google"},
		{"analytics-mixpanel", "bonds/analytics/mixpanel"},
		{"analytics-posthog", "bonds/analytics/posthog"},
		{"ai-vector-store-memory", "bonds/vectorstore/memory"},
		{"ai-vector-store-chroma", "bonds/vectorstore/chroma"},
		{"ai-vector-store-pgvector", "bonds/vectorstore/pgvector"},
		{"ai-vector-store-pinecone", "bonds/vectorstore/pinecone"},
		{"realtime-ws", "bonds/realtime/ws"},
		{"realtime-socketio", "bonds/realtime/socketio"},
		{"oauth-client-generic", "bonds/oauthclient/generic"},
		{"video-meetings-zoom", "bonds/videomeetings/zoom"},
		{"video-rooms-daily-co", "bonds/videorooms/daily"},
		{"video-rooms-livekit", "bonds/videorooms/livekit"},
		{"wearable-oura", "bonds/wearable/oura"},
		{"wearable-fitbit", "bonds/wearable/fitbit"},
		{"notification-center-database", "bonds/notificationcenter/database"},
		{"process-lifecycle-express", "bonds/processlifecycle/nethttp"},
		{"instance-leadership-postgresql", "bonds/instanceleadership/postgresql"},
		{"scheduler-postgresql", "bonds/scheduler/postgresql"},
		{"permissions-custom", "bonds/permissions/custom"},
		{"permissions-casbin", "bonds/permissions/casbin"},
		{"secrets-doppler", secretsBonds + "doppler"},
		{"secrets-molecule", secretsBonds + "molecule"},
		{"ai-image-generation-pipeline", "ai/imagepipeline"},
		{"ai-image-generation-vllm-omni", "bonds/aiimage/vllmomni"},
		{"ai-video-generation-kandinsky", "bonds/aivideo/kandinsky"},
		{"ai-video-generation-ltx", "bonds/aivideo/ltx"},
		{"ai-email-composer", "ai/emailcomposer"},
		{"ai-quiz-generation", "ai/quizgeneration"},
		{"ai-rag-qa", "ai/ragqa"},
		{"ai-moderation-pipeline", "ai/moderationpipeline"},
		{"ai-workflow-engine", "ai/workflowengine"},
		{"workflow-database", "bonds/workflow/database"},
		{"search-meilisearch", "bonds/search/meilisearch"}, {"search-typesense", "bonds/search/typesense"},
		{"search-sqlite", "bonds/search/sqlite"},
		{"search-postgres", "bonds/search/postgres"},
		{"feed", "utilities/feed"},
		{"realtime-rooms", "utilities/realtimerooms"},
		{"realtime-sse", "bonds/realtime/sse"},
		{"openapi", "utilities/openapi"},
		{"link-preview", "utilities/linkpreview"},
		{"oembed", "utilities/oembed"},
		{"imap", "utilities/imap"},
		{"audio-render", "utilities/audiorender"},
		{"media-streaming-hls", "bonds/mediastreaming/hls"},
		{"video-render", "utilities/videorender"},
		{"export-pptx", "utilities/exportpptx"},
		{"wallet-pass", "utilities/walletpass"},
		{"image-compositor", "utilities/imagecompositor"},
		{"image-jimp", "bonds/image/jimp"},
		{"image-sharp", "bonds/image/sharp"},
		{"git-workspace", "utilities/gitworkspace"},
		{"formula-engine", "utilities/formulaengine"},
		{"weather-open-meteo", "bonds/weather/openmeteo"},
		{"calendar-google", "bonds/calendar/google"}, {"calendar-microsoft", "bonds/calendar/microsoft"},
		{"flights-amadeus", "bonds/flights/amadeus"}, {"hotels-amadeus", "bonds/hotels/amadeus"}, {"travel-amadeus", "bonds/travel/amadeus"},
		{"equity-prices-iex", "bonds/equityprices/iex"},
		{"fx-rates-ecb", "bonds/fxrates/ecb"},
		{"fx-rates-openexchange", "bonds/fxrates/openexchange"},
		{"equity-prices-alpha-vantage", "bonds/equityprices/alphavantage"}, {"equity-prices-polygon", "bonds/equityprices/polygon"},
		{"uptime-fetch", "bonds/uptime/fetch"}, {"uptime-molecule", "bonds/uptime/molecule"},
		{"feature-flags-database", "bonds/featureflags/database"},
		{"resource-task", "resources/task"},
		{"resource-activity-feed", "resources/activityfeed"},
		{"resource-wiki-page", "resources/wikipage"},
		{"resource-follow", "resources/follow"},
		{"resource-review", "resources/review"},
		{"resource-subscriber", "resources/subscriber"},
		{"queue-memory", "bonds/queue/memory"},
		{"queue-sqs", "bonds/queue/sqs"},
		{"queue-rabbitmq", "bonds/queue/rabbitmq"},
		{"crypto-prices-coingecko", "bonds/cryptoprices/coingecko"}, {"crypto-prices-coinmarketcap", "bonds/cryptoprices/coinmarketcap"},
		{"http-fetch", "bonds/http/fetch"}, {"http-axios", "bonds/http/axios"},
		{"http-relay", "bonds/http/relay"},
		{"weather-openweather", "bonds/weather/openweather"},
		{"ci-github-actions", "ci/githubactions"},
		{"staging-docker-compose", "staging/dockercompose"},
		{"testing", "testing"},
		{"mock-server", "testing/mockserver"},
		{"room-type", "resources/roomtype"},
	} {
		t.Run(module.name, func(t *testing.T) { verifyModuleGuard(t, node, module.name, module.path) })
	}
}

func verifyModuleGuard(t *testing.T, node, name, path string) {
	t.Helper()
	directory := t.TempDir()
	main := filepath.Join(directory, "main.go")
	wasm := filepath.Join(directory, "module.wasm")
	fixture := fmt.Sprintf(`package main
import _ "github.com/molecule-dev/molecule/go/%s"
func main() {}
`, path)
	if err := os.WriteFile(main, []byte(fixture), 0600); err != nil {
		t.Fatal(err)
	}
	build := exec.CommandContext(t.Context(), "go", "build", "-o", wasm, main)
	build.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "CGO_ENABLED=0")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("could not build server module WebAssembly fixture: %s", output)
	}
	const runner = `
const host = process;
const fs = require('node:fs');
globalThis.crypto ??= require('node:crypto').webcrypto;
if (host.argv[3] === 'browser') globalThis.process = undefined;
require(host.argv[1]);
globalThis.window = {};
globalThis.document = {};
const go = new Go();
go.exit = (code) => { host.exitCode = code; };
WebAssembly.instantiate(fs.readFileSync(host.argv[2]), go.importObject)
  .then(({ instance }) => go.run(instance))
  .catch(() => { host.exitCode = 1; });
`
	wasmExec := filepath.Join(runtime.GOROOT(), "lib", "wasm", "wasm_exec.js")
	for _, mode := range []string{"browser", "node"} {
		t.Run(mode, func(t *testing.T) {
			output, err := exec.CommandContext(t.Context(), node, "-e", runner, wasmExec, wasm, mode).CombinedOutput()
			guardMessage := "molecule " + name + " is server-only"
			if strings.HasSuffix(name, "-amadeus") {
				guardMessage = "molecule amadeus is server-only"
			}
			if mode == "browser" {
				guarded := strings.Contains(string(output), guardMessage)
				if name == "resource-ai-conversation" {
					// The AI core can reject browser use before the resource initializes.
					guarded = guarded || strings.Contains(string(output), "molecule ai is server-only")
				}
				if name == "testing" {
					// Go initializes the test kit's server-only providers before the test kit.
					guarded = guarded || strings.Contains(string(output), "molecule cache-memory is server-only") ||
						strings.Contains(string(output), "molecule emails-capture is server-only") ||
						strings.Contains(string(output), "molecule queue-memory is server-only")
				}
				if name == "logger-axiom" {
					guarded = guarded || strings.Contains(string(output), "molecule logger-console is server-only")
				}
				if name == "rate-limit-redis" || name == "rate-limit-memory" || name == "wallet-pass" || name == "resource" || name == "mock-server" ||
					name == "realtime-sse" || name == "realtime-ws" || name == "realtime-socketio" {
					// These packages initialize server-only HTTP middleware first.
					guarded = guarded || strings.Contains(string(output), "molecule http-middleware is server-only")
				}
				if name == "resource-article" || name == "resource-comment" || name == "resource-review" || name == "resource-share" {
					// The resource framework and its HTTP middleware initialize before these resources.
					guarded = guarded || strings.Contains(string(output), "molecule resource is server-only") ||
						strings.Contains(string(output), "molecule http-middleware is server-only")
				}
				if name == "resource-article" || name == "resource-comment" {
					// Both resources import the user summaries that they expose to callers.
					guarded = guarded || strings.Contains(string(output), "molecule resource-user is server-only")
				}
				if name == "templating-mjml" {
					guarded = guarded || strings.Contains(string(output), "molecule templating-handlebars is server-only")
				}
				if name == "fx-rates-ecb" || name == "fx-rates-openexchange" {
					// The in-process cache initializes before the rate provider.
					guarded = guarded || strings.Contains(string(output), "molecule cache-memory is server-only")
				}
				if strings.HasPrefix(name, "payments-") || name == "resource-payment" || name == "resource-payment-method" {
					guarded = guarded || strings.Contains(string(output), "molecule payments is server-only")
				}
				if name == "database-pglite" {
					guarded = guarded || strings.Contains(string(output), "molecule database-postgresql is server-only")
				}
				if name == "database-motherduck" {
					guarded = guarded || strings.Contains(string(output), "molecule database-duckdb is server-only")
				}
				if name == "code-sandbox-e2b" || name == "ai-tools" {
					guarded = guarded || strings.Contains(string(output), "molecule code-sandbox is server-only")
				}
				if name == "content-moderation-molecule" || name == "content-moderation-openai" {
					guarded = guarded || strings.Contains(string(output), "molecule content-moderation is server-only")
				}
				if name == "wearable-oura" || name == "wearable-fitbit" {
					// The shared OAuth client can reject browser use before the provider initializes.
					guarded = guarded || strings.Contains(string(output), "molecule oauth-client-generic is server-only")
				}
				if strings.HasPrefix(name, "ai-") || name == "ocr-llm" || name == "ocr-teleocr" {
					guarded = guarded || strings.Contains(string(output), "molecule ai is server-only")
				}
				if err == nil || !guarded {
					t.Fatal("browser import was not rejected by the server guard")
				}
			} else if err != nil {
				t.Fatalf("server-side WebAssembly import failed: %s", output)
			}
		})
	}
}
