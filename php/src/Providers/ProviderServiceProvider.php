<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use Illuminate\Http\Client\Factory;
use Illuminate\Support\ServiceProvider;
use Molecule\AI\Alibaba;
use Molecule\AI\Anthropic;
use Molecule\AI\DeepSeek;
use Molecule\AI\Google;
use Molecule\AI\Local;
use Molecule\AI\MiniMax;
use Molecule\AI\Moonshot;
use Molecule\AI\OpenAI;
use Molecule\AI\XAI;
use Molecule\AI\Zhipu;
use Molecule\Bonds;
use Molecule\Contracts\EmailTransport;
use Molecule\Core\ActivityCapture;
use Molecule\Core\AI;
use Molecule\Core\DataStore;
use Molecule\Core\GitProvider;
use Molecule\Core\Jwt;
use Molecule\Core\Logger;
use Molecule\Core\ModelHosting;
use Molecule\Core\ProjectArchive;
use Molecule\Core\StreamEncryption;
use Molecule\Core\UploadStorage;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\CookieAdapter;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Molecule\Middleware\ExpressBodyParser;
use Molecule\Middleware\ExpressCookies;
use Molecule\Middleware\ExpressCors;
use Molecule\Middleware\FastifyBodyParser;
use Molecule\Middleware\FastifyCookies;
use Molecule\Middleware\FastifyCors;
use Molecule\Middleware\HonoBodyParser;
use Molecule\Middleware\HonoCookies;
use Molecule\Middleware\HonoCors;
use Molecule\Middleware\NestBodyParser;
use Molecule\Middleware\NestCookies;
use Molecule\Middleware\NestCors;
use Molecule\Middleware\RequestAnalytics;
use Molecule\Middleware\RequestLogging;
use Molecule\Realtime\SocketIoProvider;
use Molecule\Realtime\YjsProvider;
use Molecule\Weather\OpenMeteo;
use Molecule\Weather\OpenWeather;

final class ProviderServiceProvider extends ServiceProvider
{
    public function boot(Bonds $bonds, Factory $http): void
    {
        foreach (['analytics' => RequestAnalytics::class, 'request-logging' => RequestLogging::class] as $slug => $class) {
            if (in_array('@molecule/api-middleware-'.$slug, config('bonds'), true)) {
                $this->app->make('router')->prependMiddlewareToGroup('api', $class);
            }
        }
        if (! $bonds->isBonded('jwt')) {
            $jwt = new JsonWebToken;
            $bonds->bond('jwt', $jwt);
            $this->app->instance('molecule.jwt', $jwt);
        }
        if (! $bonds->isBonded('password')) {
            $bonds->bond('password', new Bcrypt);
        }
        foreach ($this->app->make('config')->get('bonds', []) as $package) {
            $payment = match ($package) {
                '@molecule/api-payments-capture' => new PaymentsCapture(['webhookSecret' => env('PAYMENTS_CAPTURE_WEBHOOK_SECRET'), 'catalog' => $this->app->make('config')->get('payments.catalog', [])]),
                '@molecule/api-payments-apple' => new ApplePayments,
                '@molecule/api-payments-google' => new GooglePayments,
                '@molecule/api-payments-paypal' => new PayPalPayments(null, $bonds),
                '@molecule/api-payments-revenuecat' => new RevenueCatPayments,
                '@molecule/api-payments-stripe' => new StripePayments(null, $bonds),
                default => null,
            };
            if ($payment !== null) {
                $bonds->bond('payments', $payment->providerName, $payment);
                $this->app->instance($payment::class, $payment);

                continue;
            }
            if (str_starts_with($package, '@molecule/api-project-archive-external-state-')) {
                $kind = substr($package, strlen('@molecule/api-project-archive-external-state-'));
                $resolve = function (string $id) use ($kind): array {
                    $projects = $this->app->make('config')->get('archive.'.$kind, []);

                    return $projects[$id] ?? throw new \LogicException("No $kind archive sources configured for this project.");
                };
                $archive = match ($kind) {
                    'sqlite' => new SqliteArchive($resolve),
                    'postgresql' => new PostgresqlArchive($resolve),
                    'mysql' => new MysqlArchive($resolve),
                    'd1' => new D1Archive($resolve),
                    'duckdb' => new DuckdbArchive($resolve),
                    'motherduck' => new MotherduckArchive($resolve),
                    'pglite' => new PgliteArchive($resolve),
                    default => throw new \LogicException("Unknown external state provider $kind"),
                };
                $this->app->make(ProjectArchive::class)->setExternalStateProvider($archive);
                $this->app->instance($archive::class, $archive);

                continue;
            }
            $notification = match ($package) {
                '@molecule/api-notifications-webhook' => new WebhookNotifications(env('NOTIFICATIONS_WEBHOOK_URL'), env('NOTIFICATIONS_WEBHOOK_SECRET')),
                '@molecule/api-notifications-slack' => new SlackNotifications(env('NOTIFICATIONS_SLACK_WEBHOOK_URL')),
                default => null,
            };
            if ($notification !== null) {
                $bonds->bond('notifications', $notification->name, $notification);
                $this->app->instance('molecule.notifications.'.$notification->name, $notification);
                $this->app->instance($notification::class, $notification);

                continue;
            }
            $host = match ($package) {
                '@molecule/api-git-provider-github' => new GitHubHost($http),
                '@molecule/api-git-provider-gitea' => new GiteaHost($http),
                '@molecule/api-git-provider-gitlab' => new GitLabHost($http),
                '@molecule/api-git-provider-smolforge' => new SmolForgeHost($http),
                default => null,
            };
            if ($host !== null) {
                $this->app->make(GitProvider::class)->registerGitProvider($host);
                $this->app->instance('molecule.git-provider.'.$host->id, $host);
                $this->app->instance($host::class, $host);

                continue;
            }
            $adapter = match ($package) {
                '@molecule/api-middleware-body-parser-express' => new ExpressBodyParser,
                '@molecule/api-middleware-body-parser-fastify' => new FastifyBodyParser,
                '@molecule/api-middleware-body-parser-hono' => new HonoBodyParser,
                '@molecule/api-middleware-body-parser-nestjs' => new NestBodyParser,
                '@molecule/api-middleware-cookie-parser-express' => new ExpressCookies,
                '@molecule/api-middleware-cookie-parser-fastify' => new FastifyCookies,
                '@molecule/api-middleware-cookie-parser-hono' => new HonoCookies,
                '@molecule/api-middleware-cookie-parser-nestjs' => new NestCookies,
                '@molecule/api-middleware-cors-express' => new ExpressCors,
                '@molecule/api-middleware-cors-fastify' => new FastifyCors,
                '@molecule/api-middleware-cors-hono' => new HonoCors,
                '@molecule/api-middleware-cors-nestjs' => new NestCors,
                default => null,
            };
            if ($adapter !== null) {
                $this->app->instance($adapter::class, $adapter);
                if ($adapter instanceof HonoBodyParser || $adapter instanceof ExpressBodyParser || $adapter instanceof FastifyBodyParser || $adapter instanceof NestBodyParser) {
                    $parser = $this->app->make(BodyParser::class);
                    $parser->setBodyParser($adapter);
                    $parser->setJsonParserFactory($adapter->jsonParserFactory(...));
                    if ($adapter instanceof ExpressBodyParser || $adapter instanceof FastifyBodyParser || $adapter instanceof NestBodyParser) {
                        $parser->setUploadParserFactory($adapter->uploadParserFactory(...));
                    }
                } elseif ($adapter instanceof CookieAdapter) {
                    $parser = $this->app->make(CookieParser::class);
                    $parser->setCookieParser($adapter);
                    $parser->setCookieParserFactory($adapter->cookieParserFactory(...));
                } else {
                    $cors = $this->app->make(Cors::class);
                    $cors->setCors($adapter);
                    $cors->setCorsFactory($adapter->corsFactory(...));
                }

                continue;
            }
            $aiProvider = match ($package) {
                '@molecule/api-ai-anthropic' => ['anthropic', new Anthropic(new Client, env('ANTHROPIC_API_KEY', ''), env('ANTHROPIC_BASE_URL', 'https://api.anthropic.com'))],
                '@molecule/api-ai-openai' => ['openai', new OpenAI(new Client, env('OPENAI_API_KEY'), env('OPENAI_BASE_URL'))],
                '@molecule/api-ai-google' => ['google', new Google(new Client, env('GOOGLE_AI_API_KEY') ?: env('GEMINI_API_KEY'), env('GOOGLE_AI_BASE_URL'))],
                '@molecule/api-ai-deepseek' => ['deepseek', new DeepSeek(new Client, env('DEEPSEEK_API_KEY'), env('DEEPSEEK_BASE_URL'))],
                '@molecule/api-ai-xai' => ['xai', new XAI(new Client, env('XAI_API_KEY'), env('XAI_BASE_URL'))],
                '@molecule/api-ai-alibaba' => ['alibaba', new Alibaba(new Client, env('ALIBABA_API_KEY') ?: env('DASHSCOPE_API_KEY'), env('ALIBABA_BASE_URL'))],
                '@molecule/api-ai-minimax' => ['minimax', new MiniMax(new Client, env('MINIMAX_API_KEY'), env('MINIMAX_BASE_URL'))],
                '@molecule/api-ai-moonshot' => ['moonshot', new Moonshot(new Client, env('MOONSHOT_API_KEY'), env('MOONSHOT_BASE_URL'))],
                '@molecule/api-ai-zhipu' => ['zhipu', new Zhipu(new Client, env('ZHIPU_API_KEY'), env('ZHIPU_BASE_URL'))],
                '@molecule/api-ai-local' => ['local', new Local(new Client, env('LOCAL_AI_API_KEY'), env('LOCAL_AI_BASE_URL'))],
                default => null,
            };
            if ($aiProvider !== null) {
                [$aiName, $provider] = $aiProvider;
                $this->app->make(AI::class)->setProvider($aiName, $provider);
                $this->app->instance('molecule.ai.'.$aiName, $provider);

                continue;
            }
            $oauth = match ($package) {
                '@molecule/api-oauth-apple' => new AppleOAuth(new Client),
                '@molecule/api-oauth-microsoft' => new MicrosoftOAuth(new Client),
                '@molecule/api-oauth-discord' => new DiscordOAuth(new Client),
                '@molecule/api-oauth-facebook' => new FacebookOAuth(new Client),
                '@molecule/api-oauth-github' => new GitHubOAuth(new Client),
                '@molecule/api-oauth-gitlab' => new GitLabOAuth(new Client),
                '@molecule/api-oauth-google' => new GoogleOAuth(new Client),
                '@molecule/api-oauth-linkedin' => new LinkedInOAuth(new Client),
                '@molecule/api-oauth-slack' => new SlackOAuth(new Client),
                '@molecule/api-oauth-twitter' => new TwitterOAuth(new Client),
                default => null
            };
            if ($oauth) {
                $bonds->bond('oauth', $oauth->serverName, $oauth);
                $this->app->instance('molecule.oauth.'.$oauth->serverName, $oauth);
                $this->app->instance($oauth::class, $oauth);

                continue;
            }
            if ($package === '@molecule/api-push-notifications-fcm') {
                $push = new FcmPush(['serviceAccountJson' => env('FCM_SERVICE_ACCOUNT_JSON', '')] + array_filter(['projectId' => env('FCM_PROJECT_ID'), 'clientEmail' => env('FCM_CLIENT_EMAIL'), 'privateKey' => env('FCM_PRIVATE_KEY')]));
                $bonds->bond('push-notifications', 'fcm', $push);
                $this->app->instance('molecule.push-notifications.fcm', $push);
                $this->app->instance(FcmPush::class, $push);

                continue;
            }
            $modelHost = match ($package) {
                '@molecule/api-model-hosting-cloud-run' => ['cloud-run', new CloudRunModelHosting],
                '@molecule/api-model-hosting-docker' => ['docker', new DockerModelHosting],
                '@molecule/api-model-hosting-koyeb' => ['koyeb', new KoyebModelHosting],
                '@molecule/api-model-hosting-modal' => ['modal', new ModalModelHosting],
                '@molecule/api-model-hosting-runpod' => ['runpod', new RunPodModelHosting],
                default => null,
            };
            if ($modelHost !== null) {
                [$mhName, $mhProvider] = $modelHost;
                $this->app->make(ModelHosting::class)->setProvider($mhName, $mhProvider);
                $this->app->instance('molecule.model-hosting.'.$mhName, $mhProvider);
                $this->app->instance($mhProvider::class, $mhProvider);

                continue;
            }
            if ($package === '@molecule/api-deploy-target-s3') {
                $s3Target = new S3DeployTarget;
                $bonds->bond('deploy-target', 's3', $s3Target);
                $this->app->instance('molecule.deploy-target.s3', $s3Target);
                $this->app->instance(S3DeployTarget::class, $s3Target);

                continue;
            }
            if ($package === '@molecule/api-database-d1') {
                $d1Cfg = $this->app->make('config')->get('database.d1');
                if (is_array($d1Cfg) && isset($d1Cfg['database'])) {
                    $d1 = new D1Store($d1Cfg);
                    $bonds->bond('datastore', $d1);
                    $this->app->instance('molecule.datastore', $d1);
                    $this->app->instance(D1Store::class, $d1);
                }

                continue;
            }
            if ($package === '@molecule/api-wearable-fitbit' || $package === '@molecule/api-wearable-oura') {
                $wearableKey = $package === '@molecule/api-wearable-fitbit' ? 'fitbit' : 'oura';
                $wearableCfg = $this->app->make('config')->get('wearable.'.$wearableKey);
                if (is_array($wearableCfg) && isset($wearableCfg['redirectUri'], $wearableCfg['credentialsStore'])) {
                    $wearable = $wearableKey === 'fitbit'
                        ? new FitbitWearable($wearableCfg)
                        : new OuraWearable($wearableCfg);
                    $bonds->bond('wearable', $wearable->providerName, $wearable);
                    $this->app->instance('molecule.wearable.'.$wearable->providerName, $wearable);
                    $this->app->instance($wearable::class, $wearable);
                }

                continue;
            }
            $binding = match ($package) {
                '@molecule/api-code-sandbox-docker' => ['code-sandbox', new DockerCodeSandbox([], null, $bonds)],
                '@molecule/api-code-sandbox-e2b' => ['code-sandbox', new E2bCodeSandbox([], null, null, $bonds)],
                '@molecule/api-code-sandbox-flyio' => ['code-sandbox', new FlyioCodeSandbox([], null, null, null, $bonds)],
                '@molecule/api-code-sandbox-flyio-sprites' => ['code-sandbox', new FlyioSpritesCodeSandbox([], null, null, $bonds)],
                '@molecule/api-cron-bullmq' => ['cron', new BullMQCron([], $bonds)],
                '@molecule/api-cron-node-cron' => ['cron', new NodeCron([], $bonds)],
                '@molecule/api-database-duckdb' => ['datastore', new DuckdbStore],
                '@molecule/api-database-motherduck' => ['datastore', new MotherduckStore],
                '@molecule/api-database-pglite' => ['datastore', new PgliteStore],
                '@molecule/api-deploy-rollout-default' => ['deploy-rollout', new DefaultDeployRollout],
                '@molecule/api-document-text-pdfjs' => ['document-text', new PdfjsDocumentText],
                '@molecule/api-http-relay' => ['http-client', new RelayClient],
                '@molecule/api-image-jimp' => ['image', new JimpImage],
                '@molecule/api-image-sharp' => ['image', new SharpImage],
                '@molecule/api-media-streaming-hls' => ['media-streaming', new HlsStreaming],
                '@molecule/api-ocr-teleocr' => ['ocr', $this->app->make(TeleOcr::class)],
                '@molecule/api-ocr-tesseract' => ['ocr', new TesseractOcr],
                '@molecule/api-pdf-pdfkit' => ['pdf', new PdfKitProvider],
                '@molecule/api-pdf-puppeteer' => ['pdf', new PuppeteerPdf],
                '@molecule/api-project-archive-object-storage' => ['project-archive', new ObjectStorageProjectArchive([], $bonds)],
                '@molecule/api-realtime-socketio' => ['realtime', new SocketIoProvider([], $bonds)],
                '@molecule/api-realtime-yjs' => ['realtime', new YjsProvider],
                '@molecule/api-screenshots-puppeteer' => ['screenshots', new PuppeteerScreenshots],
                '@molecule/api-search-elasticsearch' => ['search', new Elasticsearch],
                '@molecule/api-staging-docker-compose' => ['staging', new DockerComposeStaging],
                '@molecule/api-templating-mjml' => ['templating', new MjmlTemplate],
                '@molecule/api-web-content-readability' => ['web-content', new ReadabilityWebContent],
                '@molecule/api-calendar-google' => ['calendar', new GoogleCalendar],
                '@molecule/api-calendar-microsoft' => ['calendar', new MicrosoftCalendar],
                '@molecule/api-channel-discord' => ['channel', new DiscordChannel],
                '@molecule/api-channel-messenger' => ['channel', new MessengerChannel],
                '@molecule/api-channel-slack' => ['channel', new SlackChannel],
                '@molecule/api-channel-telegram' => ['channel', new TelegramChannel],
                '@molecule/api-channel-whatsapp' => ['channel', new WhatsAppChannel],
                '@molecule/api-compliance-gdpr' => ['compliance', new GdprCompliance],
                '@molecule/api-content-markdown' => ['content', new MarkdownContent],
                '@molecule/api-drug-database-rxnorm' => ['drug-database', new RxNormDrugDatabase],
                '@molecule/api-emails-inbound-agentmail' => ['emails-inbound', new AgentMailInbound],
                '@molecule/api-emails-inbound-mailgun' => ['emails-inbound', new MailgunInbound($bonds)],
                '@molecule/api-emails-inbound-ses' => ['emails-inbound', new SesInbound($bonds)],
                '@molecule/api-equity-prices-alpha-vantage' => ['equity-prices', new AlphaVantageEquityPrices],
                '@molecule/api-equity-prices-iex' => ['equity-prices', new IexEquityPrices],
                '@molecule/api-equity-prices-polygon' => ['equity-prices', new PolygonEquityPrices],
                '@molecule/api-esign-hellosign' => ['esign', new HelloSignEsign],
                '@molecule/api-flights-amadeus' => ['flights', new AmadeusFlights],
                '@molecule/api-hotels-amadeus' => ['hotels', new AmadeusHotels],
                '@molecule/api-import-export-csv' => ['import-export', new CsvImportExport($bonds)],
                '@molecule/api-kyc-stripe-identity' => ['kyc', new StripeIdentityKyc],
                '@molecule/api-multi-tenancy-schema' => ['multi-tenancy', new SchemaMultiTenancy],
                '@molecule/api-nutrition-database-open-food-facts' => ['nutrition-database', new OpenFoodFactsNutrition],
                '@molecule/api-reporting-database' => ['reporting', new DatabaseReporting($bonds)],
                '@molecule/api-shipping-easypost' => ['shipping', new EasyPostShipping],
                '@molecule/api-shipping-shippo' => ['shipping', new ShippoShipping],
                '@molecule/api-travel-amadeus' => ['travel', new AmadeusTravel],
                '@molecule/api-video-meetings-zoom' => ['video-meetings', new ZoomVideoMeetings],
                '@molecule/api-video-rooms-daily-co' => ['video-rooms', new DailyCoVideoRooms],
                '@molecule/api-video-rooms-livekit' => ['video-rooms', new LiveKitVideoRooms],
                '@molecule/api-workflow-database' => ['workflow', new DatabaseWorkflow($bonds)],
                '@molecule/api-agent-runtime-claude-code' => ['agent-runtime', new ClaudeCodeAgentRuntime($bonds)],
                '@molecule/api-agent-runtime-pi' => ['agent-runtime', new PiAgentRuntime($bonds)],
                '@molecule/api-agent-transcript-autodetect' => ['agent-transcript', new AutoTranscript],
                '@molecule/api-agent-transcript-gemini-cli' => ['agent-transcript', new GeminiTranscript],
                '@molecule/api-agent-transcript-pi' => ['agent-transcript', new PiTranscript],
                '@molecule/api-agent-transcript-cline' => ['agent-transcript', new ClineTranscript],
                '@molecule/api-agent-transcript-claude-code' => ['agent-transcript', new ClaudeCodeTranscript],
                '@molecule/api-agent-transcript-opencode' => ['agent-transcript', new OpenCodeTranscript],
                '@molecule/api-agent-transcript-copilot-chat' => ['agent-transcript', new CopilotTranscript],
                '@molecule/api-agent-transcript-molecule-ide' => ['agent-transcript', new IdeTranscript],
                '@molecule/api-agent-transcript-markdown-chat' => ['agent-transcript', new MarkdownTranscript],
                '@molecule/api-agent-transcript-codex' => ['agent-transcript', new CodexTranscript],
                '@molecule/api-agent-transcript-cursor' => ['agent-transcript', new CursorTranscript],
                '@molecule/api-agent-transcript-aider' => ['agent-transcript', new AiderTranscript],
                '@molecule/api-ai-agents-llm' => ['ai-agents', new LlmAgents($bonds)],
                '@molecule/api-ai-decisions-llm' => ['ai-decisions', new LlmDecisions($bonds)],
                '@molecule/api-ai-decisions-intern-decision' => ['ai-decisions', new InternDecisions],
                '@molecule/api-ai-decisions-jeff' => ['ai-decisions', new JeffDecisions],
                '@molecule/api-ai-decisions-jev' => ['ai-decisions', new JevDecisions],
                '@molecule/api-ai-decisions-kev' => ['ai-decisions', new KevDecisions],
                '@molecule/api-ai-decisions-laya' => ['ai-decisions', new LayaDecisions],
                '@molecule/api-ai-decisions-liquid-d1' => ['ai-decisions', new LiquidD1Decisions],
                '@molecule/api-ai-image-generation-openai' => ['ai-image-generation', new OpenAIImageGeneration(['apiKey' => env('OPENAI_API_KEY', ''), 'baseUrl' => env('OPENAI_BASE_URL')])],
                '@molecule/api-ai-image-generation-minimax' => ['ai-image-generation', new MiniMaxImageGeneration(['apiKey' => env('MINIMAX_API_KEY', ''), 'baseUrl' => env('MINIMAX_BASE_URL')])],
                '@molecule/api-ai-image-generation-stability' => ['ai-image-generation', new StabilityImageGeneration(['apiKey' => env('STABILITY_API_KEY', ''), 'baseUrl' => env('STABILITY_BASE_URL')])],
                '@molecule/api-ai-image-generation-vllm-omni' => ['ai-image-generation', new VllmOmniImageGeneration(['apiKey' => env('VLLM_OMNI_API_KEY', ''), 'baseUrl' => env('VLLM_OMNI_BASE_URL')])],
                '@molecule/api-ai-speech-openai' => ['ai-speech', new OpenAISpeech(['apiKey' => env('OPENAI_API_KEY', ''), 'baseUrl' => env('OPENAI_BASE_URL')])],
                '@molecule/api-ai-speech-elevenlabs' => ['ai-speech', new ElevenLabsSpeech(['apiKey' => env('ELEVENLABS_API_KEY', ''), 'baseUrl' => env('ELEVENLABS_BASE_URL')])],
                '@molecule/api-ai-speech-audio8' => ['ai-speech', new Audio8Speech],
                '@molecule/api-ai-speech-confucius4' => ['ai-speech', new Confucius4Speech],
                '@molecule/api-ai-speech-nemo-speech' => ['ai-speech', new NemoSpeech],
                '@molecule/api-ai-speech-whistle' => ['ai-speech', new WhistleSpeech],
                '@molecule/api-ai-translation-bergamot' => ['ai-translation', new BergamotTranslation],
                '@molecule/api-ai-translation-madlad' => ['ai-translation', new MadladTranslation],
                '@molecule/api-ai-translation-google' => ['ai-translation', new GoogleTranslation(['apiKey' => env('GOOGLE_TRANSLATE_API_KEY', ''), 'baseUrl' => env('GOOGLE_TRANSLATE_BASE_URL', 'https://translation.googleapis.com')])],
                '@molecule/api-ai-translation-deepl' => ['ai-translation', new DeepLTranslation(['apiKey' => env('DEEPL_API_KEY', ''), 'baseUrl' => env('DEEPL_BASE_URL', '')])],
                '@molecule/api-ai-embeddings-gemini' => ['ai-embeddings', new GeminiEmbeddings(['apiKey' => env('GOOGLE_AI_API_KEY') ?: env('GEMINI_API_KEY', ''), 'baseUrl' => env('GOOGLE_AI_BASE_URL')])],
                '@molecule/api-ai-embeddings-openai' => ['ai-embeddings', new OpenAIEmbeddings(['apiKey' => env('OPENAI_API_KEY', ''), 'baseUrl' => env('OPENAI_BASE_URL')])],
                '@molecule/api-ai-embeddings-molecule' => ['ai-embeddings', new HostedEmbeddings(['apiKey' => env('MOLECULE_API_KEY', ''), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-ai-embeddings-local' => ['ai-embeddings', new LocalEmbeddings],
                '@molecule/api-ai-embeddings-embeddinggemma' => ['ai-embeddings', new EmbeddingGemma],
                '@molecule/api-ai-vector-store-memory' => ['ai-vector-store', new MemoryVectorStore],
                '@molecule/api-ai-vector-store-chroma' => ['ai-vector-store', new Chroma(new Client, env('CHROMA_URL', 'http://localhost:8000'), apiKey: env('CHROMA_API_KEY'))],
                '@molecule/api-ai-vector-store-pgvector' => ['ai-vector-store', new PgVector(fn () => $this->app->make('db')->connection('pgsql')->getPdo())],
                '@molecule/api-ai-vector-store-pinecone' => ['ai-vector-store', new PineconeVectorStore(['apiKey' => env('PINECONE_API_KEY', ''), 'host' => env('PINECONE_HOST', '')])],
                '@molecule/api-ai-video-generation-kandinsky' => ['ai-video-generation', new KandinskyVideoGeneration],
                '@molecule/api-ai-video-generation-ltx' => ['ai-video-generation', new LtxVideoGeneration],
                '@molecule/api-ai-video-generation-minimax' => ['ai-video-generation', new MiniMaxVideoGeneration(['apiKey' => env('MINIMAX_API_KEY', ''), 'baseUrl' => env('MINIMAX_BASE_URL')])],
                '@molecule/api-paracrine-file' => ['paracrine', new FileParacrine],
                '@molecule/api-process-lifecycle-express' => ['process-lifecycle', new ExpressProcessLifecycle],
                '@molecule/api-uptime-fetch' => ['uptime', new FetchUptime],
                '@molecule/api-uptime-molecule' => ['uptime', new HostedUptime(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-oauth-client-generic' => ['oauth-client', new GenericOAuth(new Client)],
                '@molecule/api-queue-rabbitmq' => ['queue', new RabbitProvider],
                '@molecule/api-jwt-jsonwebtoken' => ['jwt', new JsonWebToken],
                '@molecule/api-jwt-webcrypto' => ['jwt', new WebCryptoJwt(env('JWT_SECRET', ''), Jwt::expiresTime())],

                '@molecule/api-external-auth-supabase' => ['external-auth', new Supabase(environment: static fn (string $key) => env($key))],
                '@molecule/api-text-provenance-overlap' => ['text-provenance', new Overlap],
                '@molecule/api-ai-decisions-molecule' => ['ai-decisions', new HostedDecisions(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-ai-rag-llm' => ['ai-rag', $this->app->make(LlmRag::class)],
                '@molecule/api-ai-speech-llm' => ['ai-speech', $this->app->make(LlmSpeech::class)],
                '@molecule/api-ocr-llm' => ['ocr', $this->app->make(LlmOcr::class)],
                '@molecule/api-ai-classification-llm' => ['ai-classification', $this->app->make(LlmClassifier::class)],
                '@molecule/api-ai-summarization-llm' => ['ai-summarization', $this->app->make(LlmSummary::class)],
                '@molecule/api-ai-translation-llm' => ['ai-translation', $this->app->make(LlmTranslation::class)],
                '@molecule/api-ai-speech-molecule' => ['ai-speech', new HostedSpeech(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-ai-translation-molecule' => ['ai-translation', new HostedTranslation(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-ai-summarization-molecule' => ['ai-summarization', new HostedSummary(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-ai-image-generation-molecule' => ['ai-image-generation', new HostedImages(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-web-content-molecule' => ['web-content', new HostedWebContent(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-screenshots-molecule' => ['screenshots', new HostedScreenshots(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-document-text-molecule' => ['document-text', new HostedDocumentText(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-ocr-molecule' => ['ocr', new HostedOcr(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-web-search-molecule' => ['web-search', new HostedWebSearch(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-geolocation-google' => ['geolocation', new GoogleMaps(['apiKey' => env('GOOGLE_MAPS_API_KEY'), 'baseUrl' => env('GOOGLE_MAPS_BASE_URL')])],
                '@molecule/api-geolocation-molecule' => ['geolocation', new HostedGeolocation(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-permissions-custom' => ['permissions', new CustomPermissions],
                '@molecule/api-permissions-casbin' => ['permissions', new CasbinPermissions],
                '@molecule/api-i18n-simple' => ['i18n', new SimpleI18n],
                '@molecule/api-geolocation-photon' => ['geolocation', new Photon(['baseUrl' => env('PHOTON_BASE_URL'), 'language' => env('PHOTON_LANG')])],
                '@molecule/api-geolocation-nominatim' => ['geolocation', new Nominatim(['baseUrl' => env('NOMINATIM_BASE_URL'), 'email' => env('NOMINATIM_EMAIL'), 'userAgent' => env('NOMINATIM_USER_AGENT', 'molecule-app')])],
                '@molecule/api-geolocation-mapbox' => ['geolocation', new Mapbox(new Client, env('MAPBOX_ACCESS_TOKEN', ''))],
                '@molecule/api-web-search-brave' => ['web-search', new BraveWebSearch(new Client, env('BRAVE_SEARCH_API_KEY', ''))],
                '@molecule/api-emails-capture' => ['email', new EmailCapture($bonds)],
                '@molecule/api-sms-twilio' => ['sms', new Twilio(['accountSid' => env('TWILIO_ACCOUNT_SID'), 'authToken' => env('TWILIO_AUTH_TOKEN'), 'defaultFrom' => env('TWILIO_FROM_NUMBER')])],
                '@molecule/api-sms-vonage' => ['sms', new Vonage(['apiKey' => env('VONAGE_API_KEY'), 'apiSecret' => env('VONAGE_API_SECRET'), 'defaultFrom' => env('VONAGE_FROM_NUMBER')])],
                '@molecule/api-sms-capture' => ['sms', new SmsCapture($bonds)],
                '@molecule/api-channel-capture' => ['channel', new ChannelCapture($bonds)],
                '@molecule/api-push-notifications-molecule' => ['push-notifications', new HostedPush(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-push-notifications-web-push' => ['push-notifications', new WebPushProvider(defaults: array_filter(['email' => env('VAPID_EMAIL'), 'publicKey' => env('VAPID_PUBLIC_KEY'), 'privateKey' => env('VAPID_PRIVATE_KEY')]))],
                '@molecule/api-push-capture' => ['push-notifications', new PushCapture($bonds)],
                '@molecule/api-webhook-http' => ['webhook', new HttpWebhook],
                '@molecule/api-webhook-queue' => ['webhook', new QueueWebhook],
                '@molecule/api-webhook-capture' => ['webhook', new WebhookCapture($bonds)],
                '@molecule/api-weather-openweather' => ['weather', new OpenWeather(new Client, env('OPENWEATHER_API_KEY', ''), env('OPENWEATHER_BASE_URL'))],
                '@molecule/api-weather-open-meteo' => ['weather', new OpenMeteo(new Client, env('OPEN_METEO_API_KEY', ''), env('OPEN_METEO_BASE_URL'))],
                '@molecule/api-ocr-textract' => ['ocr', new TextractOcr],
                '@molecule/api-emails-ses' => ['email', new SesMail($http)],
                '@molecule/api-ai-translation-amazon' => ['ai-translation', new AmazonTranslate],
                '@molecule/api-password-scrypt' => ['password', new Scrypt],
                '@molecule/api-password-bcrypt' => ['password', new Bcrypt],
                '@molecule/api-logger-axiom' => ['logger', new AxiomLogger(new Axiom($http), ['level' => env('AXIOM_LOG_LEVEL', 'info')])],
                '@molecule/api-logger-pino' => ['logger', new Pino(['level' => env('LOG_LEVEL', 'trace'), 'name' => env('APP_NAME')])],
                '@molecule/api-logger-winston' => ['logger', new Winston(['level' => env('LOG_LEVEL', 'trace')])],
                '@molecule/api-content-moderation-openai' => ['content-classifier', new OpenaiClassifier(['apiKey' => env('OPENAI_API_KEY'), 'baseUrl' => env('OPENAI_BASE_URL')])],
                '@molecule/api-content-moderation-molecule' => ['content-classifier', new HostedClassifier(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-logger-loglevel' => ['logger', new Loglevel],
                '@molecule/api-logger-console' => ['logger', new ConsoleLogger],
                '@molecule/api-activity-console' => ['activity-sink', new ConsoleActivity($this->app->make(Logger::class))],
                '@molecule/api-error-tracking-sentry' => ['error-tracking', new SentryTracker(env('SENTRY_DSN'), env('SENTRY_ENVIRONMENT', env('NODE_ENV')), env('SENTRY_TRACES_SAMPLE_RATE'))],
                '@molecule/api-error-tracking-console' => ['error-tracking', new ConsoleTracker($bonds->getLogger())],
                '@molecule/api-http-fetch' => ['http-client', new FetchClient],
                '@molecule/api-http-axios' => ['http-client', new AxiosClient],
                '@molecule/api-activity-http' => ['activity-sink', new HttpActivity($http, $this->app->make(Logger::class))],
                '@molecule/api-analytics-http' => ['analytics', new HttpAnalytics($http)],
                '@molecule/api-config-env' => ['config', new EnvConfig(getenv())],
                '@molecule/api-search-sqlite' => ['search', new SqliteSearch($this->app->make('db')->connection('sqlite'))],
                '@molecule/api-search-postgres' => ['search', new PostgresSearch($this->app->make('db')->connection('pgsql'))],
                '@molecule/api-upstream-balancer-default' => ['upstream-balancer', new DefaultBalancer],
                '@molecule/api-monitoring-default' => ['monitoring', new DefaultMonitoring($bonds)],
                '@molecule/api-search-meilisearch' => ['search', new Meilisearch(new Client, env('MEILISEARCH_URL', 'http://127.0.0.1:7700'), env('MEILISEARCH_API_KEY', ''))],
                '@molecule/api-search-typesense' => ['search', new Typesense(new Client, env('TYPESENSE_PROTOCOL', 'http').'://'.env('TYPESENSE_HOST', '127.0.0.1').':'.env('TYPESENSE_PORT', 8108), env('TYPESENSE_API_KEY', ''))],
                '@molecule/api-encryption-aes' => ['encryption', new Aes(env('ENCRYPTION_KEY', ''))],
                '@molecule/api-encryption-webcrypto' => ['encryption', new WebCrypto(env('ENCRYPTION_KEY', ''))],
                '@molecule/api-rate-limit-memory' => ['rate-limit', new MemoryRateLimit],
                '@molecule/api-rate-limit-redis' => ['rate-limit', new RedisRateLimit(Connections::redis(...), failMode: env('REDIS_RATE_LIMIT_FAIL_MODE', 'closed'))],
                '@molecule/api-sitemap-xml' => ['sitemap', new XmlSitemap],
                '@molecule/api-cache-memory' => ['cache', new MemoryCache],
                '@molecule/api-cache-memcached' => ['cache', new MemcachedCache(Connections::memcached(...))],
                '@molecule/api-cache-redis' => ['cache', new RedisCache(Connections::redis(...))],
                '@molecule/api-notification-center-database' => ['notification-center', new DatabaseNotificationCenter],
                '@molecule/api-feature-flags-database' => ['feature-flags', new DatabaseFlags('runtime_flags')],
                '@molecule/api-audit-database' => ['audit', new DatabaseAudit($this->app->make(DataStore::class))],
                '@molecule/api-audit-file' => ['audit', new FileAudit(env('AUDIT_DIRECTORY', storage_path('logs')))],
                '@molecule/api-queue-sqs' => ['queue', SqsProvider::fromEnvironment()],
                '@molecule/api-queue-memory' => ['queue', new QueueProvider],
                '@molecule/api-queue-redis' => ['queue', new RedisQueueProvider(Connections::redis(...))],
                '@molecule/api-analytics-axiom' => ['analytics', new Axiom($http)],
                '@molecule/api-analytics-posthog' => ['analytics', new PostHog],
                '@molecule/api-crypto-prices-coingecko' => ['crypto-prices', new CoinGecko($http, env('COINGECKO_API_KEY'), env('COINGECKO_BASE_URL'))],
                '@molecule/api-crypto-prices-coinmarketcap' => ['crypto-prices', new CoinMarketCap($http, env('COINMARKETCAP_API_KEY'), env('COINMARKETCAP_BASE_URL'))],
                '@molecule/api-two-factor-otplib' => ['two-factor', new Totp],
                '@molecule/api-fx-rates-ecb' => ['fx-rates', new Ecb($http, $bonds)],
                '@molecule/api-fx-rates-openexchange' => ['fx-rates', new OpenExchange($http, $bonds, env('OPENEXCHANGE_FX_BASE_URL', 'https://openexchangerates.org/api'))],
                '@molecule/api-analytics-mixpanel' => ['analytics', new Mixpanel($http)],
                '@molecule/api-emails-resend' => ['email', new ResendMail($http)],
                '@molecule/api-emails-sendmail' => ['email', new Sendmail($http)],
                '@molecule/api-pdf-molecule' => ['pdf', new HostedPdf(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-image-molecule' => ['image', new HostedImage(['apiKey' => env('MOLECULE_API_KEY'), 'servicesUrl' => env('MOLECULE_SERVICES_URL')])],
                '@molecule/api-secrets-molecule' => ['secrets', new MoleculeVault($http)],
                '@molecule/api-templating-handlebars' => ['templating', new Handlebars],
                '@molecule/api-scheduler-default' => ['scheduler', new DefaultScheduler],
                '@molecule/api-scheduler-cloudflare' => ['scheduler', new CloudflareScheduler],
                '@molecule/api-scheduler-postgresql' => ['scheduler', new PostgresScheduler(connectionString: env('DATABASE_URL'))],
                '@molecule/api-instance-leadership-postgresql' => ['instance-leadership', new PostgresLeadership(env('DATABASE_URL'))],
                '@molecule/api-emails-mailgun' => ['email', new Mailgun($http)],
                '@molecule/api-emails-sendgrid' => ['email', new SendGrid($http)],
                '@molecule/api-secrets-env' => ['secrets', new Environment],
                '@molecule/api-secrets-doppler' => ['secrets', new Doppler($http)],
                default => null,
            };
            if ($binding !== null) {
                [$category, $provider] = $binding;
                $bonds->bond($category, $provider);
                $this->app->instance('molecule.'.$category, $provider);
                $contract = match (true) {
                    $provider instanceof Analytics => Analytics::class,
                    $provider instanceof EmailTransport => EmailTransport::class,
                    $provider instanceof Secrets => Secrets::class,
                    default => $provider::class,
                };
                $this->app->instance($contract, $provider);
                if ($provider instanceof Analytics || $provider instanceof AxiomLogger) {
                    $this->app->terminating($provider->flush(...));
                }

            }
        }
        foreach ($this->app->make('config')->get('bonds', []) as $package) {
            if (! str_starts_with($package, '@molecule/api-uploads-')) {
                continue;
            }
            $storage = $this->storage(substr($package, strlen('@molecule/api-uploads-')), $bonds);
            $bonds->bond('uploads', $storage);
            $this->app->instance('molecule.uploads', $storage);
            $this->app->instance(UploadStorage::class, $storage);
            $this->app->instance($storage::class, $storage);
        }
        if (in_array('@molecule/api-activity-capture', config('bonds'), true)) {
            $this->app->make(ActivityCapture::class)->setupActivityCapture();
            foreach (['email', 'sms', 'channel', 'push-notifications', 'webhook', 'activity-sink'] as $name) {
                if ($provider = $bonds->get($name)) {
                    $this->app->instance('molecule.'.$name, $provider);
                }
            }
            if ($bonds->get('email') instanceof EmailTransport) {
                $this->app->instance(EmailTransport::class, $bonds->get('email'));
            }
        }
    }

    private function storage(string $driver, Bonds $bonds): UploadStorage
    {
        if ($driver === 'encrypted') {
            $cipher = $bonds->get('encryption');
            if (! $cipher instanceof StreamEncryption) {
                throw new \LogicException('Encrypted uploads require a bonded stream encryption provider.');
            }
            $inner = env('UPLOADS_ENCRYPTED_INNER', 'filesystem');
            if ($inner === 'encrypted') {
                throw new \LogicException('An encrypted upload provider cannot wrap itself.');
            }

            return new EncryptedUploads($this->storage($inner, $bonds), $cipher);
        }

        return match ($driver) {
            'filesystem' => new FilesystemUploads(env('FILE_UPLOAD_PATH', storage_path('app/uploads'))),
            's3' => S3Uploads::fromEnv(),
            'mirror' => new MirrorUploads([
                ['name' => 'filesystem', 'provider' => $this->storage('filesystem', $bonds)],
                ['name' => 's3', 'provider' => $this->storage('s3', $bonds)],
            ]),
            default => throw new \LogicException('Unsupported upload provider.'),
        };
    }
}
