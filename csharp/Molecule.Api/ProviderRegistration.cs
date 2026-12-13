using Molecule.Core;
using RabbitMQ.Client;
using StackExchange.Redis;

namespace Molecule.Api;

public static class ProviderRegistration
{
  public static IServiceCollection AddProviders(this IServiceCollection services, IConfiguration config)
  {
    services.AddHttpClient(string.Empty).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
    AxiomIngester Axiom(IServiceProvider sp) => new(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["AXIOM_TOKEN"] ?? "", config["AXIOM_DATASET"] ?? "", config["AXIOM_EDGE_URL"], config["AXIOM_ORG_ID"], Env: config["NODE_ENV"]), sp.GetService<TimeProvider>());
    var packages = config.GetSection("injected").Get<string[]>() ?? [];
    services.RegisterDataServices(config, packages);
    services.AddSingleton(sp => new Courses(sp.GetRequiredService<DatabaseApi>(), e => e is Npgsql.PostgresException { SqlState: "23505" } or Microsoft.Data.Sqlite.SqliteException { SqliteExtendedErrorCode: 2067 } or MySqlConnector.MySqlException { Number: 1062 }));
    if (config.GetSection("PaymentPlans").Get<PaymentPlan[]>() is { Length: > 0 } plans)
    {
      services.AddBond<IPlanService>("plans", new PlanCatalog(plans));
      services.AddBondFactory<IPaymentRecords>("paymentRecords", sp => new DatabasePaymentRecords(sp.GetRequiredService<IServiceScopeFactory>()));
    }
    if (packages.Contains("@molecule/api-jwt-webcrypto")) services.AddBondFactory<ISessionTokens>("jwt", sp => new WebCryptoJwt(config.Required("JWT_SECRET"), config.GetValue("JWT_EXPIRES_TIME", 604800), sp.GetRequiredService<TimeProvider>()));
    else services.AddBondFactory<ISessionTokens>("jwt", sp => ActivatorUtilities.CreateInstance<RsaSessionTokens>(sp));
    if (packages.Contains("@molecule/api-cache-redis") || packages.Contains("@molecule/api-rate-limit-redis") || packages.Contains("@molecule/api-queue-redis"))
      services.AddSingleton<IConnectionMultiplexer>(_ => ConnectionMultiplexer.Connect(RedisQueue.ConnectionOptions(config)));
    services.AddSingleton(new InstalledBonds(packages));
    services.AddSingleton<LanguageTasks>();
    if (!packages.Contains("@molecule/api-password-scrypt"))
      services.AddBond<IPasswordProvider>("password", new BcryptPasswords());
    else
      services.AddBond<IPasswordProvider>("password", new ScryptPasswords());
    services.AddSingleton(sp =>
    {
      var client = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
      client.Timeout = Timeout.InfiniteTimeSpan;
      return new Hosted(client, config);
    });
    foreach (var package in packages)
    {
      const string bodyPrefix = "@molecule/api-middleware-body-parser-";
      if (package.StartsWith(bodyPrefix, StringComparison.Ordinal) && Enum.TryParse<MiddlewareFlavor>(package[bodyPrefix.Length..], true, out var bodyFlavor))
      {
        var body = new BodyParser(bodyFlavor);
        if (bodyFlavor != MiddlewareFlavor.Hono) services.AddBond<ParserFactory>("middleware:body-parser:upload-factory", args => MultipartUploads.Create((UploadParserOptions)args[0]!));
        services.AddBond<HttpMiddleware>("middleware:body-parser", body.Default());
        services.AddBond<ParserFactory>("middleware:body-parser:json-factory", args => body.Create(args.FirstOrDefault() as System.Text.Json.Nodes.JsonObject));
        continue;
      }
      const string corsPrefix = "@molecule/api-middleware-cors-";
      if (package.StartsWith(corsPrefix, StringComparison.Ordinal) && Enum.TryParse<MiddlewareFlavor>(package[corsPrefix.Length..], true, out var corsFlavor))
      {
        var cors = new CorsMiddleware(corsFlavor, config);
        services.AddBond<HttpMiddleware>("middleware:cors", cors.Default());
        services.AddBond<ParserFactory>("middleware:cors:factory", args => cors.Create(args.FirstOrDefault() as System.Text.Json.Nodes.JsonObject ?? new()));
        continue;
      }
      const string cookiePrefix = "@molecule/api-middleware-cookie-parser-";
      if (package.StartsWith(cookiePrefix, StringComparison.Ordinal) && Enum.TryParse<MiddlewareFlavor>(package[cookiePrefix.Length..], true, out var flavor))
      {
        var parser = new CookieParser(flavor);
        services.AddBond<HttpMiddleware>("middleware:cookie-parser", parser.Create());
        services.AddBond<ParserFactory>("middleware:cookie-parser:factory", args => parser.Create(args.FirstOrDefault() switch { string key => [key], string[] keys => keys, _ => null }, args.ElementAtOrDefault(1) as Func<string, string>));
        continue;
      }
      const string readerPrefix = "@molecule/api-agent-transcript-";
      if (package.StartsWith(readerPrefix, StringComparison.Ordinal))
      {
        services.AddBond<Molecule.Core.Delegates.IAgentTranscriptProvider>("agent-transcript", new TranscriptReader(package[readerPrefix.Length..]));
        continue;
      }
      const string oauthPrefix = "@molecule/api-oauth-";
      if (package.StartsWith(oauthPrefix, StringComparison.Ordinal) && OAuthAuthorization.Supports(package[oauthPrefix.Length..]))
      {
        var provider = package[oauthPrefix.Length..];
        services.AddBond<IOAuthAuthorization>("oauth", new OAuthAuthorization(provider, config), provider);
        if (provider == "apple")
          services.AddBondFactory<IOAuthVerifier>("oauth-verify", sp => new OAuthApple(config, sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), sp.GetService<TimeProvider>()), provider);
        else if (provider == "microsoft")
          services.AddBondFactory<IOAuthVerifier>("oauth-verify", sp => new OAuthMicrosoft(config, sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), clock: sp.GetService<TimeProvider>()), provider);
        else if (OAuthProfile.Supports(provider))
          services.AddBondFactory<IOAuthVerifier>("oauth-verify", sp => new OAuthProfile(provider, config, sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual")), provider);
        continue;
      }
      const string decisionPrefix = "@molecule/api-ai-decisions-";
      if (package.StartsWith(decisionPrefix, StringComparison.Ordinal) && Decisions.Defaults.ContainsKey(package[decisionPrefix.Length..]))
      {
        var name = package[decisionPrefix.Length..];
        services.AddBondFactory<IDecisions>("ai-decisions", sp =>
        {
          var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
          http.Timeout = Timeout.InfiniteTimeSpan;
          return new Decisions(http, name, config);
        });
        continue;
      }
      const string prefix = "@molecule/api-ai-";
      if (package.StartsWith(prefix, StringComparison.Ordinal) && ChatCompletions.Defaults.ContainsKey(package[prefix.Length..]))
      {
        var name = package[prefix.Length..];
        services.AddBondFactory<IChatProvider>("ai", sp => ActivatorUtilities.CreateInstance<ChatCompletions>(sp, name), name);
        continue;
      }
      switch (package)
      {
        case "@molecule/api-i18n-simple":
          services.AddBond<ITranslator>("i18n", new LocaleTranslator()); break;
        case "@molecule/api-config-env":
          services.AddBondFactory<IConfigProvider>("config", _ => new EnvironmentConfig(Environment.GetEnvironmentVariables().Cast<System.Collections.DictionaryEntry>().ToDictionary(pair => (string)pair.Key, pair => (string?)pair.Value))); break;
        case "@molecule/api-permissions-custom":
          services.AddBond<Molecule.Core.Delegates.IPermissionsProvider>("permissions", new CustomPermissions()); break;
        case "@molecule/api-encryption-aes":
        case "@molecule/api-encryption-webcrypto":
          services.AddBondFactory<Molecule.Core.Delegates.IEncryptionProvider>("encryption", _ =>
          {
            var key = config["ENCRYPTION_KEY"] ?? throw new InvalidOperationException("ENCRYPTION_KEY environment variable is required for AES encryption provider");
            return package.EndsWith("-aes", StringComparison.Ordinal) ? new AesEncryption(key) : new WebCryptoAes(key);
          }); break;
        case "@molecule/api-uploads-filesystem":
          services.AddBondFactory<IUploads>("uploads", _ => new FileUploads(config["FILE_UPLOAD_PATH"])); break;
        case "@molecule/api-realtime-ws":
          services.AddBondFactory<IRealtime>("realtime", sp => new WebSocketRealtime(sp.GetService<TimeProvider>())); break;
        case "@molecule/api-ai-anthropic":
          services.AddBondFactory<IChatProvider>("ai", sp => ActivatorUtilities.CreateInstance<Anthropic>(sp), "anthropic");
          break;
        case "@molecule/api-secrets-env":
          services.AddBondFactory<ISecrets>("secrets", sp => ActivatorUtilities.CreateInstance<EnvironmentSecrets>(sp));
          break;
        case "@molecule/api-secrets-doppler":
          services.AddBondFactory<ISecrets>("secrets", sp => ActivatorUtilities.CreateInstance<Doppler>(sp));
          break;
        case "@molecule/api-notifications-slack":
          services.AddBondFactory<INotificationsProvider>("notifications", sp => new SlackNotifications(sp.GetRequiredService<HttpClient>(), config["NOTIFICATIONS_SLACK_WEBHOOK_URL"]), "slack");
          break;
        case "@molecule/api-notifications-webhook":
          services.AddBondFactory<INotificationsProvider>("notifications", sp => new WebhookNotifications(sp.GetRequiredService<HttpClient>(), config["NOTIFICATIONS_WEBHOOK_URL"], config["NOTIFICATIONS_WEBHOOK_SECRET"]), "webhook");
          break;
        case "@molecule/api-templating-handlebars":
          services.AddBond<Molecule.Core.Delegates.ITemplatingProvider>("templating", new HandlebarsTemplates()); break;
        case "@molecule/api-project-archive-external-state-postgresql":
        case "@molecule/api-project-archive-external-state-mysql":
          var server = package.Split('-')[^1];
          services.AddBondFactory<IDatabaseArchive>("project-archive-external-state", sp => new ServerArchive(server, project =>
          {
            var resolver = sp.GetKeyedService<Func<string, Task<string[]>>>("archive-" + server);
            if (resolver == null) throw new InvalidOperationException("No project database URL resolver was registered for " + server);
            return resolver(project);
          }), server); break;
        case "@molecule/api-project-archive-external-state-duckdb":
        case "@molecule/api-project-archive-external-state-sqlite":
          var engine = package.Split('-')[^1];
          services.AddBondFactory<IDatabaseArchive>("project-archive-external-state", sp => new FileDatabaseArchive(engine, project =>
          {
            var resolver = sp.GetKeyedService<Func<string, Task<string[]>>>("archive-" + engine);
            if (resolver == null) throw new InvalidOperationException("No project database path resolver was registered for " + engine);
            return resolver(project);
          }, config["SQLITE_ARCHIVE_BIN"] ?? "sqlite3"), engine); break;
        case "@molecule/api-equity-prices-alpha-vantage":
        case "@molecule/api-equity-prices-iex":
        case "@molecule/api-equity-prices-polygon":
          var equity = package.EndsWith("-vantage", StringComparison.Ordinal) ? "alpha" : package.Split('-')[^1];
          var equityPrefix = equity == "alpha" ? "ALPHA_VANTAGE" : equity.ToUpperInvariant();
          services.AddBondFactory<Molecule.Core.Delegates.IEquityPricesProvider>("equity-prices", sp => new EquityPrices(sp.GetRequiredService<IHttpClientFactory>().CreateClient("data-bonds"), equity, config[equityPrefix + "_API_KEY"], config[equityPrefix + "_BASE_URL"])); break;
        case "@molecule/api-crypto-prices-coingecko":
        case "@molecule/api-crypto-prices-coinmarketcap":
          var cmc = package.EndsWith("-coinmarketcap", StringComparison.Ordinal);
          var feedPrefix = cmc ? "COINMARKETCAP" : "COINGECKO";
          services.AddBondFactory<Molecule.Core.Delegates.ICryptoPricesProvider>("crypto-prices", sp => new CoinPrices(sp.GetRequiredService<IHttpClientFactory>().CreateClient("data-bonds"), cmc, config[feedPrefix + "_API_KEY"], config[feedPrefix + "_BASE_URL"])); break;
        case "@molecule/api-fx-rates-ecb":
        case "@molecule/api-fx-rates-openexchange":
          var ecb = package.EndsWith("-ecb", StringComparison.Ordinal);
          services.AddBondFactory<Molecule.Core.Delegates.IFxRatesProvider>("fx-rates", sp => new FxRates(sp.GetRequiredService<IHttpClientFactory>().CreateClient("data-bonds"), ecb, config["OPENEXCHANGE_APP_ID"], config[ecb ? "ECB_FX_BASE_URL" : "OPENEXCHANGE_FX_BASE_URL"], cache: sp.GetRequiredService<Bonds>().Get<ICache>("cache"))); break;
        case "@molecule/api-cron-node-cron":
          services.AddBondFactory<Molecule.Core.Delegates.ICronProvider>("cron", sp => new CronJobs(time: sp.GetService<TimeProvider>(), log: sp.GetRequiredService<Bonds>().GetLogger())); break;
        case "@molecule/api-scheduler-default":
        case "@molecule/api-scheduler-cloudflare":
          services.AddBondFactory<Molecule.Core.Delegates.ISchedulerProvider>("scheduler", sp => new ScheduledJobs(package.EndsWith("-cloudflare", StringComparison.Ordinal), clock: sp.GetService<TimeProvider>(), logger: sp.GetRequiredService<Bonds>().GetLogger())); break;
        case "@molecule/api-logger-pino":
          services.AddBond<ILogSink>("logger", new StructuredLogger(true)); break;
        case "@molecule/api-logger-winston":
          services.AddBond<ILogSink>("logger", new StructuredLogger(false)); break;
        case "@molecule/api-error-tracking-sentry":
          services.AddBondFactory<IErrorTrackingProvider>("error-tracking", sp => new SentryErrors(k => config[k], sp.GetRequiredService<Bonds>().GetLogger())); break;
        case "@molecule/api-logger-loglevel":
          services.AddBond<ILogSink>("logger", new LevelLogger());
          break;
        case "@molecule/api-error-tracking-console":
          services.AddBondFactory<IErrorTrackingProvider>("error-tracking", sp => new ConsoleErrors(sp.GetRequiredService<Bonds>()));
          break;
        case "@molecule/api-content-markdown":
          services.AddBond<IContentProvider>("content", new MarkdownContent());
          break;
        case "@molecule/api-logger-axiom":
          services.AddBondFactory<ILogSink>("logger", sp => new AxiomLogger(Axiom(sp), new ConsoleLogger())); break;
        case "@molecule/api-analytics-axiom":
          services.AddBondFactory<IAnalytics>("analytics", sp => new AxiomAnalytics(Axiom(sp))); break;
        case "@molecule/api-logger-console":
          services.AddBond<ILogSink>("logger", new ConsoleLogger());
          break;
        case "@molecule/api-git-provider-github":
        case "@molecule/api-git-provider-gitlab":
        case "@molecule/api-git-provider-gitea":
        case "@molecule/api-git-provider-smolforge":
          services.AddSingleton<IGitProvider>(sp => new GitForge(package["@molecule/api-git-provider-".Length..], sp.GetRequiredService<HttpApi>()));
          break;
        case "@molecule/api-upstream-balancer-default":
          services.AddBond<IUpstreamBalancer>("upstream-balancer", new DefaultBalancer());
          break;
        case "@molecule/api-activity-console":
          services.AddBondFactory<IActivitySink>("activity-sink", sp => new ConsoleActivity(sp.GetRequiredService<MoleculeLogger>()));
          break;
        case "@molecule/api-activity-http":
          services.AddBondFactory<IActivitySink>("activity-sink", sp => new HttpActivity(sp.GetRequiredService<HttpClient>(), sp.GetRequiredService<MoleculeLogger>(), key => config[key]));
          break;
        case "@molecule/api-analytics-http":
          services.AddBondFactory<IAnalytics>("analytics", sp => new HttpAnalytics(sp.GetRequiredService<HttpClient>(), config["MOLECULE_ANALYTICS_URL"]));
          break;
        case "@molecule/api-analytics-posthog":
          services.AddBondFactory<IAnalytics>("analytics", sp => ActivatorUtilities.CreateInstance<PostHog>(sp));
          break;
        case "@molecule/api-analytics-mixpanel":
          services.AddBondFactory<IAnalytics>("analytics", sp => ActivatorUtilities.CreateInstance<Mixpanel>(sp));
          break;
        case "@molecule/api-emails-capture":
          services.AddBondFactory<IEmailTransport>("email", sp => new EmailCapture(sp.GetRequiredService<Activity>(), sp.GetRequiredService<Bonds>()));
          break;
        case "@molecule/api-emails-inbound-mailgun":
          services.AddBondFactory<IInboundEmail>("emails-inbound", sp => new MailgunInbound(sp.GetRequiredService<Emails>(), sp.GetRequiredService<Secrets>(), config, sp.GetService<TimeProvider>() ?? TimeProvider.System)); break;
        case "@molecule/api-emails-mailgun":
          services.AddBondFactory<IEmailTransport>("email", sp => ActivatorUtilities.CreateInstance<Mailgun>(sp));
          break;
        case "@molecule/api-text-provenance-overlap":
          services.AddBond<Molecule.Core.Delegates.ITextProvenanceProvider>("text-provenance", new TextOverlap()); break;
        case "@molecule/api-emails-sendmail":
          services.AddBondFactory<IEmailTransport>("email", sp => new Sendmail(config["SENDMAIL_PATH"] is { Length: > 0 } path ? path : "/usr/sbin/sendmail", new AnalyticsApi(sp.GetRequiredService<Bonds>()))); break;
        case "@molecule/api-emails-sendgrid":
          services.AddBondFactory<IEmailTransport>("email", sp => ActivatorUtilities.CreateInstance<SendGrid>(sp));
          break;
        case "@molecule/api-cache-memory":
          services.AddBondFactory<ICache>("cache", sp => new MemoryCache(sp.GetService<TimeProvider>() ?? TimeProvider.System));
          break;
        case "@molecule/api-cache-memcached":
          services.AddBond<ICache>("cache", new MemcachedCache(config["MEMCACHED_HOST"] ?? "localhost", config.GetValue("MEMCACHED_PORT", 11211)));
          break;
        case "@molecule/api-oauth-client-generic":
          services.AddBondFactory<Molecule.Core.Delegates.IOauthClientProvider>("oauth-client", sp => new OAuthClient(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), sp.GetService<TimeProvider>() ?? TimeProvider.System)); break;
        case "@molecule/api-two-factor-otplib":
          services.AddBondFactory<Molecule.Core.Delegates.ITwoFactorProvider>("two-factor", sp => new Totp(sp.GetService<TimeProvider>() ?? TimeProvider.System)); break;
        case "@molecule/api-content-moderation-molecule":
          services.AddBondFactory<IContentClassifier>("content-classifier", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-content-moderation-openai":
          services.AddBondFactory<IContentClassifier>("content-classifier", sp => new OpenAiClassifier(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config)); break;
        case "@molecule/api-notification-center-database":
          services.AddBondFactory<Molecule.Core.Delegates.INotificationCenterProvider>("notification-center", sp => new NotificationDatabase(sp.GetRequiredService<IServiceScopeFactory>(), sp.GetService<TimeProvider>() ?? TimeProvider.System)); break;
        case "@molecule/api-monitoring-default":
          services.AddBondFactory<IMonitoringProvider>("monitoring", sp => new DefaultMonitoring(sp.GetRequiredService<Bonds>(), sp.GetService<TimeProvider>())); break;
        case "@molecule/api-uptime-molecule":
          services.AddBondFactory<IUptime>("uptime", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-http-fetch":
          services.AddBondFactory<IHttpProvider>("http-client", sp => new FetchClient(sp.GetRequiredService<IHttpClientFactory>())); break;
        case "@molecule/api-http-axios":
          services.AddBondFactory<IHttpProvider>("http-client", sp => new AxiosClient(sp.GetRequiredService<IHttpClientFactory>())); break;
        case "@molecule/api-ocr-tesseract":
          services.AddBondFactory<IOcr>("ocr", sp => new Tesseract(new(config["Tesseract:Language"] ?? "eng", config["Tesseract:LangPath"], config.GetValue<bool>("Tesseract:Gzip")))); break;
        case "@molecule/api-ocr-llm":
          services.AddBondFactory<IOcr>("ocr", sp => new LanguageMedia(sp.GetRequiredService<ChatProviders>())); break;
        case "@molecule/api-ai-speech-openai":
          services.AddBondFactory<ISpeech>("ai-speech", sp => new OpenAiSpeech(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["OPENAI_API_KEY"] ?? "", config["OPENAI_BASE_URL"]))); break;
        case "@molecule/api-ai-speech-elevenlabs":
          services.AddBondFactory<ISpeech>("ai-speech", sp => new ElevenLabsSpeech(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["ELEVENLABS_API_KEY"] ?? "", config["ELEVENLABS_BASE_URL"]))); break;
        case "@molecule/api-ai-speech-llm":
          services.AddBondFactory<ISpeech>("ai-speech", sp => new LanguageMedia(sp.GetRequiredService<ChatProviders>())); break;
        case "@molecule/api-ocr-molecule":
          services.AddBondFactory<IOcr>("ocr", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-document-text-molecule":
          services.AddBondFactory<Molecule.Core.Delegates.IDocumentTextProvider>("document-text", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-ai-embeddings-openai":
          services.AddBondFactory<IEmbeddingProvider>("ai-embeddings", sp => new OpenAiEmbeddings(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["OPENAI_API_KEY"] ?? "", config["OPENAI_BASE_URL"]))); break;
        case "@molecule/api-ai-embeddings-gemini":
          services.AddBondFactory<IEmbeddingProvider>("ai-embeddings", sp => new GeminiEmbeddings(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(string.IsNullOrEmpty(config["GOOGLE_AI_API_KEY"]) ? config["GEMINI_API_KEY"] ?? "" : config["GOOGLE_AI_API_KEY"]!, config["GOOGLE_AI_BASE_URL"]), sp.GetRequiredService<Secrets>())); break;
        case "@molecule/api-ai-embeddings-molecule":
          services.AddBondFactory<IEmbeddingProvider>("ai-embeddings", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-ai-translation-amazon": services.RegisterAws(config, "translate"); break;
        case "@molecule/api-emails-ses": services.RegisterAws(config, "ses"); break;
        case "@molecule/api-ocr-textract": services.RegisterAws(config, "textract"); break;
        case "@molecule/api-ai-translation-google":
          services.AddBondFactory<ILanguageTranslation>("ai-translation", sp => new CloudTranslation(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), true, new(config["GOOGLE_TRANSLATE_API_KEY"] ?? "", config["GOOGLE_TRANSLATE_BASE_URL"]))); break;
        case "@molecule/api-ai-translation-deepl":
          services.AddBondFactory<ILanguageTranslation>("ai-translation", sp => new CloudTranslation(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), false, new(config["DEEPL_API_KEY"] ?? "", config["DEEPL_BASE_URL"]))); break;
        case "@molecule/api-ai-translation-molecule":
          services.AddBondFactory<ILanguageTranslation>("ai-translation", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-ai-translation-llm":
          services.AddBondFactory<ILanguageTranslation>("ai-translation", sp => new LanguageTranslation(sp.GetRequiredService<ChatProviders>())); break;
        case "@molecule/api-ai-summarization-llm":
          services.AddBondFactory<ISummarizer>("ai-summarization", sp => sp.GetRequiredService<LanguageTasks>()); break;
        case "@molecule/api-ai-summarization-molecule":
          services.AddBondFactory<ISummarizer>("ai-summarization", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-web-content-molecule":
          services.AddBondFactory<Molecule.Core.Delegates.IWebContentProvider>("web-content", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-image-molecule":
          services.AddBondFactory<IImageTransform>("image", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-screenshots-molecule":
          services.AddBondFactory<Molecule.Core.Delegates.IScreenshotsProvider>("screenshots", sp => sp.GetRequiredService<Hosted>()); break;
        case "@molecule/api-multi-tenancy-schema":
          services.AddBondFactory<Molecule.Core.Delegates.IMultiTenancyProvider>("multi-tenancy", sp => new SchemaTenancy(sp.GetService<TenantOptions>() ?? new(config["Tenancy:Header"] ?? "x-tenant-id", config["Tenancy:DefaultTenantId"]), sp.GetService<TimeProvider>())); break;
        case "@molecule/api-feature-flags-database":
          services.AddBondFactory<Molecule.Core.Delegates.IFeatureFlagsProvider>("feature-flags", sp => new DatabaseFlags(sp.GetRequiredService<DatabaseApi>(), config["FeatureFlags:TableName"] ?? "feature_flags", sp.GetService<TimeProvider>())); break;
        case "@molecule/api-audit-file":
          services.AddBondFactory<Molecule.Core.Delegates.IAuditProvider>("audit", sp => new FileAudit(config["Audit:Directory"] ?? "./audit-logs", config.GetValue<long?>("Audit:MaxFileSize") ?? 10485760, config["Audit:FilePrefix"] ?? "audit", sp.GetService<TimeProvider>())); break;
        case "@molecule/api-audit-database":
          services.AddBondFactory<Molecule.Core.Delegates.IAuditProvider>("audit", sp => new DatabaseAudit(sp.GetRequiredService<DatabaseApi>(), config["Audit:TableName"] ?? "audit_log", sp.GetService<TimeProvider>())); break;
        case "@molecule/api-geolocation-google":
          services.AddBondFactory<Molecule.Core.Delegates.IGeolocationProvider>("geolocation", sp => new MapServices(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), true, new(ApiKey: config["GOOGLE_MAPS_API_KEY"] is { Length: > 0 } key ? key : throw new InvalidOperationException("GOOGLE_MAPS_API_KEY environment variable is required for the Google geolocation provider."), BaseUrl: config["GOOGLE_MAPS_BASE_URL"]))); break;
        case "@molecule/api-geolocation-mapbox":
          services.AddBondFactory<Molecule.Core.Delegates.IGeolocationProvider>("geolocation", sp => new MapServices(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), false, new(AccessToken: config["MAPBOX_ACCESS_TOKEN"] is { Length: > 0 } key ? key : throw new InvalidOperationException("MAPBOX_ACCESS_TOKEN environment variable is required for the Mapbox geolocation provider."), BaseUrl: config["MAPBOX_BASE_URL"]))); break;
        case "@molecule/api-geolocation-photon":
          services.AddBondFactory<Molecule.Core.Delegates.IGeolocationProvider>("geolocation", sp => new OpenGeocoding(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), true, new(config["PHOTON_BASE_URL"], config["PHOTON_LANG"]))); break;
        case "@molecule/api-geolocation-nominatim":
          services.AddBondFactory<Molecule.Core.Delegates.IGeolocationProvider>("geolocation", sp => new OpenGeocoding(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), false, new(config["NOMINATIM_BASE_URL"], Email: config["NOMINATIM_EMAIL"], UserAgent: config["NOMINATIM_USER_AGENT"] ?? "molecule-app"))); break;
        case "@molecule/api-geolocation-molecule":
          services.AddBondFactory<Molecule.Core.Delegates.IGeolocationProvider>("geolocation", sp => sp.GetRequiredService<Hosted>());
          break;
        case "@molecule/api-web-search-molecule":
          services.AddBondFactory<IWebSearch>("web-search", sp => sp.GetRequiredService<Hosted>());
          break;
        case "@molecule/api-ai-speech-molecule":
          services.AddBondFactory<ISpeech>("ai-speech", sp => sp.GetRequiredService<Hosted>());
          break;
        case "@molecule/api-ai-image-generation-minimax":
          services.AddBondFactory<IImageGenerator>("ai-image-generation", sp => { var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"); http.Timeout = Timeout.InfiniteTimeSpan; return new MinimaxImages(http, new(config["MINIMAX_API_KEY"] ?? "", config["MINIMAX_BASE_URL"], config["MINIMAX_IMAGE_MODEL"]), sp.GetRequiredService<Secrets>(), sp.GetRequiredService<Bonds>().GetLogger()); }); break;
        case "@molecule/api-ai-image-generation-openai":
          services.AddBondFactory<IImageGenerator>("ai-image-generation", sp => new OpenAiImages(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["OPENAI_API_KEY"] ?? "", config["OPENAI_BASE_URL"]))); break;
        case "@molecule/api-ai-image-generation-stability":
          services.AddBondFactory<IImageGenerator>("ai-image-generation", sp => new StabilityImages(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["STABILITY_API_KEY"] ?? "", config["STABILITY_BASE_URL"]))); break;
        case "@molecule/api-ai-image-generation-molecule":
          services.AddBondFactory<IImageGenerator>("ai-image-generation", sp => sp.GetRequiredService<Hosted>());
          break;
        case "@molecule/api-ai-rag-llm":
          services.AddBondFactory<ILanguageRetrieval>("ai-rag", sp => sp.GetRequiredService<LanguageTasks>()); break;
        case "@molecule/api-ai-classification-llm":
          services.AddBondFactory<ILanguageClassifier>("ai-classification", sp => sp.GetRequiredService<LanguageTasks>()); break;
        case "@molecule/api-ai-decisions-llm":
          services.AddBondFactory<IDecisions>("ai-decisions", sp => sp.GetRequiredService<LanguageTasks>()); break;
        case "@molecule/api-ai-decisions-molecule":
          services.AddBondFactory<IDecisions>("ai-decisions", sp => sp.GetRequiredService<Hosted>());
          break;
        case "@molecule/api-channel-capture":
          services.AddBondFactory<IChannelProvider>("channel", sp => new ChannelCapture(sp.GetRequiredService<Activity>())); break;
        case "@molecule/api-web-search-brave":
          services.AddBondFactory<IWebSearch>("web-search", sp => new BraveSearch(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["BRAVE_SEARCH_API_KEY"] ?? ""))); break;
        case "@molecule/api-sms-twilio":
          services.AddBondFactory<Molecule.Core.Delegates.ISmsProvider>("sms", sp => new TwilioSms(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["TWILIO_ACCOUNT_SID"], config["TWILIO_AUTH_TOKEN"], config["TWILIO_FROM_NUMBER"]))); break;
        case "@molecule/api-sms-vonage":
          services.AddBondFactory<Molecule.Core.Delegates.ISmsProvider>("sms", sp => new VonageSms(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["VONAGE_API_KEY"], config["VONAGE_API_SECRET"], config["VONAGE_FROM_NUMBER"]))); break;
        case "@molecule/api-sms-capture":
          services.AddBondFactory<Molecule.Core.Delegates.ISmsProvider>("sms", sp => new SmsCapture(sp.GetRequiredService<Activity>())); break;
        case "@molecule/api-push-capture":
          services.AddBondFactory<IWebPush>("push-notifications", sp => new PushCapture(sp.GetRequiredService<Activity>())); break;
        case "@molecule/api-sitemap-xml":
          services.AddBondFactory<Molecule.Core.Delegates.ISitemapProvider>("sitemap", _ => new XmlSitemap()); break;
        case "@molecule/api-webhook-http":
        case "@molecule/api-webhook-queue":
          services.AddHttpClient("webhook").ConfigurePrimaryHttpMessageHandler(WebhookTransport.CreateHandler);
          services.AddBondFactory<Molecule.Core.Delegates.IWebhookProvider>("webhook", sp => new WebhookDelivery(sp.GetRequiredService<IHttpClientFactory>().CreateClient("webhook"), new(Queued: package.EndsWith("-queue", StringComparison.Ordinal)))); break;
        case "@molecule/api-webhook-capture":
          services.AddBondFactory<Molecule.Core.Delegates.IWebhookProvider>("webhook", sp => new WebhookCapture(sp.GetRequiredService<Activity>())); break;
        case "@molecule/api-payments-capture":
          services.AddBondFactory<IPaymentProvider>("payments", sp => new CapturePayments(new Payments(config), sp.GetService<TimeProvider>() ?? TimeProvider.System, environment: key => config[key]), "stripe");
          break;
        case "@molecule/api-flights-amadeus":
          services.AddBondFactory<Molecule.Core.Delegates.IFlightsProvider>("flights", sp => new AmadeusFlights(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-hotels-amadeus":
          services.AddBondFactory<Molecule.Core.Delegates.IHotelsProvider>("hotels", sp => new AmadeusHotels(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-travel-amadeus":
          services.AddBondFactory<Molecule.Core.Delegates.ITravelProvider>("travel", sp => new AmadeusTravel(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-shipping-easypost":
          services.AddBondFactory<Molecule.Core.Delegates.IShippingProvider>("shipping", sp => new EasyPostShipping(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config));
          break;
        case "@molecule/api-shipping-shippo":
          services.AddBondFactory<Molecule.Core.Delegates.IShippingProvider>("shipping", sp => new ShippoShipping(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config));
          break;
        case "@molecule/api-esign-hellosign":
          services.AddBondFactory<Molecule.Core.Delegates.IEsignProvider>("esign", sp => new HelloSignEsign(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config));
          break;
        case "@molecule/api-kyc-stripe-identity":
          services.AddBondFactory<Molecule.Core.Delegates.IKycProvider>("kyc", sp => new StripeIdentityKyc(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-video-meetings-zoom":
          services.AddBondFactory<Molecule.Core.Delegates.IVideoMeetingsProvider>("video-meetings", sp => new ZoomVideoMeetings(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-video-rooms-daily-co":
          services.AddBondFactory<Molecule.Core.Delegates.IVideoRoomsProvider>("video-rooms", sp => new DailyCoVideoRooms(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config));
          break;
        case "@molecule/api-video-rooms-livekit":
          services.AddBondFactory<Molecule.Core.Delegates.IVideoRoomsProvider>("video-rooms", sp => new LiveKitVideoRooms(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-channel-discord":
          services.AddBondFactory<IChannelProvider>("channel", sp => new DiscordChannelProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["CHANNEL_DISCORD_BOT_TOKEN"], config["CHANNEL_DISCORD_PUBLIC_KEY"]), sp.GetService<TimeProvider>()), "discord"); break;
        case "@molecule/api-channel-messenger":
          services.AddBondFactory<IChannelProvider>("channel", sp => new MessengerChannelProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN"], config["CHANNEL_MESSENGER_APP_SECRET"]), sp.GetService<TimeProvider>()), "messenger"); break;
        case "@molecule/api-channel-slack":
          services.AddBondFactory<IChannelProvider>("channel", sp => new SlackChannelProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["SLACK_BOT_TOKEN"], config["SLACK_SIGNING_SECRET"]), sp.GetService<TimeProvider>()), "slack"); break;
        case "@molecule/api-channel-telegram":
          services.AddBondFactory<IChannelProvider>("channel", sp => new TelegramChannelProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["CHANNEL_TELEGRAM_BOT_TOKEN"], config["CHANNEL_TELEGRAM_WEBHOOK_SECRET"]), sp.GetService<TimeProvider>()), "telegram"); break;
        case "@molecule/api-channel-whatsapp":
          services.AddBondFactory<IChannelProvider>("channel", sp => new WhatsAppChannelProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["CHANNEL_WHATSAPP_ACCESS_TOKEN"], config["CHANNEL_WHATSAPP_PHONE_NUMBER_ID"], config["CHANNEL_WHATSAPP_APP_SECRET"]), sp.GetService<TimeProvider>()), "whatsapp"); break;
        case "@molecule/api-calendar-google":
          services.AddBondFactory<Molecule.Core.Delegates.ICalendarProvider>("calendar", sp => new GoogleCalendarProvider(sp.GetRequiredService<HttpApi>(), new(config["OAUTH_GOOGLE_CLIENT_ID"], config["OAUTH_GOOGLE_CLIENT_SECRET"]), sp.GetService<TimeProvider>(), sp.GetService<MoleculeLogger>())); break;
        case "@molecule/api-calendar-microsoft":
          services.AddBondFactory<Molecule.Core.Delegates.ICalendarProvider>("calendar", sp => new MicrosoftCalendarProvider(sp.GetRequiredService<HttpApi>(), new(config["OAUTH_MICROSOFT_CLIENT_ID"], config["OAUTH_MICROSOFT_CLIENT_SECRET"]), sp.GetService<TimeProvider>(), sp.GetService<MoleculeLogger>())); break;
        case "@molecule/api-weather-open-meteo":
          services.AddBondFactory<Molecule.Core.Delegates.IWeatherProvider>("weather", sp => new OpenMeteoWeatherProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["OPEN_METEO_BASE_URL"], config["OPEN_METEO_API_KEY"]))); break;
        case "@molecule/api-weather-openweather":
          services.AddBondFactory<Molecule.Core.Delegates.IWeatherProvider>("weather", sp => new OpenWeatherProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["OPENWEATHER_BASE_URL"], config["OPENWEATHER_API_KEY"]))); break;
        case "@molecule/api-drug-database-rxnorm":
          services.AddBondFactory<Molecule.Core.Delegates.IDrugDatabaseProvider>("drug-database", sp => new RxNormDrugDatabaseProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["RXNORM_BASE_URL"]))); break;
        case "@molecule/api-nutrition-database-open-food-facts":
          services.AddBondFactory<Molecule.Core.Delegates.INutritionDatabaseProvider>("nutrition-database", sp => new OpenFoodFactsNutritionProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), new(config["OPEN_FOOD_FACTS_BASE_URL"], config["OPEN_FOOD_FACTS_USER_AGENT"]), sp.GetService<TimeProvider>())); break;
        case "@molecule/api-wearable-fitbit":
          services.AddBondFactory<IWearableProvider>("wearable", sp => new FitbitWearableProvider(sp.GetRequiredService<HttpApi>(), new(config["OAUTH_FITBIT_REDIRECT_URI"] ?? config["APP_ORIGIN"] ?? "", sp.GetService<IWearableCredentialsStore>() ?? new InMemoryWearableCredentialsStore(), config["OAUTH_FITBIT_CLIENT_ID"], config["OAUTH_FITBIT_CLIENT_SECRET"], sp.GetService<IFitbitCodeVerifierStore>() ?? new InMemoryFitbitCodeVerifierStore()), sp.GetService<MoleculeLogger>()), "fitbit"); break;
        case "@molecule/api-wearable-oura":
          services.AddBondFactory<IWearableProvider>("wearable", sp => new OuraWearableProvider(sp.GetRequiredService<HttpApi>(), new(config["OAUTH_OURA_REDIRECT_URI"] ?? config["APP_ORIGIN"] ?? "", sp.GetService<IWearableCredentialsStore>() ?? new InMemoryWearableCredentialsStore(), config["OAUTH_OURA_CLIENT_ID"], config["OAUTH_OURA_CLIENT_SECRET"]), sp.GetService<MoleculeLogger>()), "oura"); break;
        case "@molecule/api-emails-resend":
          services.AddBondFactory<IEmailTransport>("email", sp => new ResendEmailTransport(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, sp.GetRequiredService<Secrets>(), new AnalyticsApi(sp.GetRequiredService<Bonds>()))); break;
        case "@molecule/api-emails-inbound-agentmail":
          services.AddBondFactory<IInboundEmail>("emails-inbound", sp => new AgentMailInbound(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, sp.GetRequiredService<Secrets>(), sp.GetService<TimeProvider>())); break;
        case "@molecule/api-emails-inbound-ses":
          services.AddBondFactory<IInboundEmail>("emails-inbound", sp => new SesInbound(sp.GetRequiredService<Emails>(), sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, sp.GetService<TimeProvider>())); break;
        case "@molecule/api-secrets-molecule":
          services.AddBondFactory<ISecrets>("secrets", sp => new MoleculeSecrets(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, logger: sp.GetRequiredService<Bonds>().GetLogger(), analytics: new AnalyticsApi(sp.GetRequiredService<Bonds>()), clock: sp.GetService<TimeProvider>())); break;
        case "@molecule/api-push-notifications-fcm":
          services.AddBondFactory<INativePush>("push-notifications", sp => new FcmPushProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, logger: sp.GetRequiredService<Bonds>().GetLogger(), analytics: new AnalyticsApi(sp.GetRequiredService<Bonds>()), clock: sp.GetService<TimeProvider>()), "fcm"); break;
        case "@molecule/api-push-notifications-molecule":
          services.AddBondFactory<IWebPush>("push-notifications", sp => new MoleculePushProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config)); break;
        case "@molecule/api-push-notifications-web-push":
          services.AddBondFactory<IWebPush>("push-notifications", sp => new WebPushProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, sp.GetRequiredService<Bonds>().GetLogger(), sp.GetService<TimeProvider>())); break;
        case "@molecule/api-external-auth-supabase":
          services.AddBondFactory<Molecule.Core.Delegates.IExternalAuthProvider>("external-auth", sp => new SupabaseExternalAuth(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config)); break;
        case "@molecule/api-uptime-fetch":
          services.AddBondFactory<IUptime>("uptime", sp => new FetchUptimeMonitor(clock: sp.GetService<TimeProvider>())); break;
        case "@molecule/api-http-relay":
          services.AddBondFactory<IHttpProvider>("http-client", sp => new HttpRelayProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config)); break;
        case "@molecule/api-payments-apple":
          services.AddBondFactory<IPaymentProvider>("payments", sp => new ApplePayments(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>(), secrets: sp.GetService<Secrets>(), logger: sp.GetRequiredService<Bonds>().GetLogger()), "apple"); break;
        case "@molecule/api-payments-google":
          services.AddBondFactory<IPaymentProvider>("payments", sp => new GooglePayments(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>(), secrets: sp.GetService<Secrets>(), logger: sp.GetRequiredService<Bonds>().GetLogger()), "google"); break;
        case "@molecule/api-payments-paypal":
          services.AddBondFactory<IPaymentProvider>("payments", sp => new PayPalPayments(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, new Payments(config), bonds: sp.GetRequiredService<Bonds>(), clock: sp.GetService<TimeProvider>(), secrets: sp.GetService<Secrets>(), logger: sp.GetRequiredService<Bonds>().GetLogger()), "paypal"); break;
        case "@molecule/api-payments-revenuecat":
          services.AddBondFactory<IPaymentProvider>("payments", sp => new RevenueCatPayments(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>(), secrets: sp.GetService<Secrets>(), logger: sp.GetRequiredService<Bonds>().GetLogger()), "revenuecat"); break;
        case "@molecule/api-payments-stripe":
          services.AddBondFactory<IPaymentProvider>("payments", sp => new StripePayments(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, new Payments(config), bonds: sp.GetRequiredService<Bonds>(), clock: sp.GetService<TimeProvider>(), secrets: sp.GetService<Secrets>(), logger: sp.GetRequiredService<Bonds>().GetLogger()), "stripe"); break;
        case "@molecule/api-ai-google":
          services.AddBondFactory<IChatProvider>("ai", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new GoogleAiProvider(http, config, new GoogleAiOptions(Translator: sp.GetRequiredService<Bonds>().Get<ITranslator>("i18n"), Logger: sp.GetRequiredService<Bonds>().GetLogger()));
          }, "google"); break;
        case "@molecule/api-ai-local":
          services.AddBondFactory<IChatProvider>("ai", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new LocalAiProvider(http, config, new LocalAiOptions(Logger: sp.GetRequiredService<Bonds>().GetLogger()));
          }, "local"); break;
        case "@molecule/api-ai-agents-llm":
          services.AddBondFactory<IAiAgentsProvider>("ai-agents", sp => new LlmAgentsProvider(sp.GetRequiredService<ChatProviders>(), translator: sp.GetRequiredService<Bonds>().Get<ITranslator>("i18n")), "llm"); break;
        case "@molecule/api-ocr-teleocr":
          services.AddBondFactory<IOcr>("ocr", sp => new TeleOcrProvider(sp.GetRequiredService<ChatProviders>(), config)); break;
        case "@molecule/api-ai-translation-madlad":
          services.AddBondFactory<ILanguageTranslation>("ai-translation", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new MadladTranslationProvider(http, config);
          }); break;
        case "@molecule/api-ai-translation-bergamot":
          services.AddBondFactory<ILanguageTranslation>("ai-translation", sp => new BergamotTranslationProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config, clock: sp.GetService<TimeProvider>())); break;
        case "@molecule/api-ai-speech-audio8":
          services.AddBondFactory<ISpeech>("ai-speech", _ => new Audio8SpeechProvider(null, key => config[key])); break;
        case "@molecule/api-ai-speech-confucius4":
          services.AddBondFactory<ISpeech>("ai-speech", _ => new Confucius4SpeechProvider(null, key => config[key])); break;
        case "@molecule/api-ai-speech-nemo-speech":
          services.AddBondFactory<ISpeech>("ai-speech", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new NemoSpeechProvider(http, null, key => config[key]);
          }); break;
        case "@molecule/api-ai-speech-whistle":
          services.AddBondFactory<ISpeech>("ai-speech", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new WhistleSpeechProvider(new WhistleEngineLoader(http), null, key => config[key]);
          }); break;
        case "@molecule/api-ai-image-generation-vllm-omni":
          services.AddBondFactory<IImageGenerator>("ai-image-generation", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new VllmOmniImages(http, null, sp.GetRequiredService<Secrets>(), key => config[key]);
          }); break;
        case "@molecule/api-ai-video-generation-kandinsky":
          services.AddBondFactory<IAiVideoGenerationProvider>("ai-video-generation", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new KandinskyVideos(http, null, sp.GetRequiredService<Secrets>(), key => config[key]);
          }); break;
        case "@molecule/api-ai-video-generation-ltx":
          services.AddBondFactory<IAiVideoGenerationProvider>("ai-video-generation", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new LtxVideos(http, null, sp.GetRequiredService<Secrets>(), key => config[key]);
          }); break;
        case "@molecule/api-ai-video-generation-minimax":
          services.AddBondFactory<IAiVideoGenerationProvider>("ai-video-generation", sp =>
          {
            var http = sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual");
            http.Timeout = Timeout.InfiniteTimeSpan;
            return new MinimaxVideos(http, null, sp.GetRequiredService<Secrets>(), key => config[key]);
          }); break;
        case "@molecule/api-ai-embeddings-local":
          services.AddBondFactory<IEmbeddingProvider>("ai-embeddings", _ => new LocalEmbeddings(env: key => config[key])); break;
        case "@molecule/api-ai-embeddings-embeddinggemma":
          services.AddBondFactory<IEmbeddingProvider>("ai-embeddings", sp => new EmbeddingGemma(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), env: key => config[key])); break;
        case "@molecule/api-model-hosting-cloud-run":
          services.AddBondFactory<IModelHostingProvider>("model-hosting", sp => new CloudRunModelHostingProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), configuration: config, secrets: sp.GetRequiredService<Secrets>(), clock: sp.GetService<TimeProvider>()), "cloud-run"); break;
        case "@molecule/api-model-hosting-docker":
          services.AddBondFactory<IModelHostingProvider>("model-hosting", sp => new DockerModelHostingProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), configuration: config, clock: sp.GetService<TimeProvider>()), "docker"); break;
        case "@molecule/api-model-hosting-koyeb":
          services.AddBondFactory<IModelHostingProvider>("model-hosting", sp => new KoyebModelHostingProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), configuration: config, secrets: sp.GetRequiredService<Secrets>(), clock: sp.GetService<TimeProvider>()), "koyeb"); break;
        case "@molecule/api-model-hosting-modal":
          services.AddBondFactory<IModelHostingProvider>("model-hosting", sp => new ModalModelHostingProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), configuration: config, secrets: sp.GetRequiredService<Secrets>(), clock: sp.GetService<TimeProvider>()), "modal"); break;
        case "@molecule/api-model-hosting-runpod":
          services.AddBondFactory<IModelHostingProvider>("model-hosting", sp => new RunPodModelHostingProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), configuration: config, secrets: sp.GetRequiredService<Secrets>(), clock: sp.GetService<TimeProvider>()), "runpod"); break;
        case "@molecule/api-agent-runtime-claude-code":
          services.AddBondFactory<IAgentRuntimeProvider>("agent-runtime", sp => new ClaudeCodeAgentRuntime(sp.GetRequiredService<Bonds>(), clock: sp.GetService<TimeProvider>())); break;
        case "@molecule/api-agent-runtime-pi":
          services.AddBondFactory<IAgentRuntimeProvider>("agent-runtime", sp => new PiAgentRuntime(sp.GetRequiredService<Bonds>(), clock: sp.GetService<TimeProvider>())); break;
        case "@molecule/api-deploy-rollout-default":
          services.AddBondFactory<DefaultDeployRolloutProvider>("deploy-rollout", _ => new DefaultDeployRolloutProvider()); break;
        case "@molecule/api-deploy-target-s3":
          services.AddBondFactory<IDeployTargetProvider>("deploy-target", sp => S3DeployTarget.FromConfiguration(config, cfg => new AwsS3DeployClient(cfg), sp.GetService<TimeProvider>()), "s3"); break;
        case "@molecule/api-staging-docker-compose":
          services.AddBondFactory<DockerComposeStagingProvider>("staging", _ => new DockerComposeStagingProvider()); break;
        case "@molecule/api-pdf-molecule":
          services.AddBondFactory<Molecule.Core.Delegates.IPdfProvider>("pdf", sp => new MoleculePdfProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), configuration: config)); break;
        case "@molecule/api-pdf-pdfkit":
          services.AddBondFactory<Molecule.Core.Delegates.IPdfProvider>("pdf", _ => new PdfKitProvider()); break;
        case "@molecule/api-pdf-puppeteer":
          services.AddBondFactory<Molecule.Core.Delegates.IPdfProvider>("pdf", _ => new PuppeteerPdfProvider()); break;
        case "@molecule/api-screenshots-puppeteer":
          services.AddBondFactory<Molecule.Core.Delegates.IScreenshotsProvider>("screenshots", _ => new PuppeteerScreenshotsProvider()); break;
        case "@molecule/api-document-text-pdfjs":
          services.AddBondFactory<Molecule.Core.Delegates.IDocumentTextProvider>("document-text", _ => new PdfjsDocumentTextProvider()); break;
        case "@molecule/api-image-jimp":
          services.AddBondFactory<IImageTransform>("image", _ => new JimpImageProvider()); break;
        case "@molecule/api-image-sharp":
          services.AddBondFactory<IImageTransform>("image", _ => new SharpImageProvider()); break;
        case "@molecule/api-media-streaming-hls":
          services.AddBondFactory<Molecule.Core.Delegates.IMediaStreamingProvider>("media-streaming", _ => new HlsStreamingProvider()); break;
        case "@molecule/api-templating-mjml":
          services.AddBondFactory<Molecule.Core.Delegates.ITemplatingProvider>("templating", _ => new MjmlTemplates()); break;
        case "@molecule/api-web-content-readability":
          services.AddBondFactory<Molecule.Core.Delegates.IWebContentProvider>("web-content", _ => new ReadabilityWebContentProvider()); break;
        case "@molecule/api-search-elasticsearch":
          services.AddBondFactory<Molecule.Core.Delegates.ISearchProvider>("search", sp => new ElasticsearchSearchProvider(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), env: key => config[key])); break;
        case "@molecule/api-search-postgres":
          services.AddBondFactory<Molecule.Core.Delegates.ISearchProvider>("search", sp => new PostgresSearchProvider(sp.GetRequiredService<DatabaseApi>())); break;
        case "@molecule/api-search-sqlite":
          services.AddBondFactory<Molecule.Core.Delegates.ISearchProvider>("search", sp => new SqliteSearchProvider(sp.GetRequiredService<DatabaseApi>(), sp.GetService<AnalyticsApi>())); break;
        case "@molecule/api-queue-sqs":
          services.AddBondFactory<IMessageQueue>("queue", sp => new SqsQueueProvider(env: key => config[key], logger: sp.GetRequiredService<Bonds>().GetLogger())); break;
        case "@molecule/api-cron-bullmq":
          services.AddBondFactory<Molecule.Core.Delegates.ICronProvider>("cron", sp => new BullMqCronProvider(
            new BullMqCronConfig(
              new BullMqRedisConnectionOptions(
                Host: config["REDIS_HOST"],
                Port: config.GetValue<int?>("REDIS_PORT"),
                Password: config["REDIS_PASSWORD"],
                Username: config["REDIS_USERNAME"],
                Db: config.GetValue<int?>("REDIS_DB"),
                Url: config["REDIS_URL"]),
              QueueName: config["CRON_QUEUE_NAME"] ?? "molecule-cron",
              Timezone: config["CRON_TIMEZONE"]),
            logger: sp.GetRequiredService<Bonds>().GetLogger(),
            clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-scheduler-postgresql":
          services.AddBondFactory<Molecule.Core.Delegates.ISchedulerProvider>("scheduler", sp => new PostgresSchedulerProvider(
            new PostgresSchedulerOptions(ConnectionString: config["DATABASE_URL"]),
            clock: sp.GetService<TimeProvider>(),
            logger: sp.GetRequiredService<Bonds>().GetLogger(),
            env: k => config[k]));
          break;
        case "@molecule/api-instance-leadership-postgresql":
          services.AddBondFactory<ILeadershipProvider>("instance-leadership", sp => new PostgresInstanceLeadershipProvider(
            new PostgresLeaderLockOptions(
              LockId: config.GetValue<long?>("INSTANCE_LEADERSHIP_LOCK_ID") ?? 8675310,
              ConnectionString: config["DATABASE_URL"]),
            retryMs: config.GetValue<int?>("INSTANCE_LEADERSHIP_RETRY_MS") ?? 2000,
            clock: sp.GetService<TimeProvider>(),
            logger: sp.GetRequiredService<Bonds>().GetLogger(),
            env: k => config[k]));
          break;
        case "@molecule/api-compliance-gdpr":
          services.AddBondFactory<Molecule.Core.Delegates.IComplianceProvider>("compliance", sp => new GdprComplianceProvider(
            clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-reporting-database":
          services.AddBondFactory<Molecule.Core.Delegates.IReportingProvider>("reporting", sp => new DatabaseReportingProvider(
            sp.GetRequiredService<DatabaseApi>(),
            clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-workflow-database":
          services.AddBondFactory<Molecule.Core.Delegates.IWorkflowProvider>("workflow", sp => new DatabaseWorkflowProvider(
            sp.GetRequiredService<DatabaseApi>(),
            clock: sp.GetService<TimeProvider>(),
            translator: sp.GetRequiredService<Bonds>().Get<ITranslator>("i18n")));
          break;
        case "@molecule/api-permissions-casbin":
          services.AddBondFactory<Molecule.Core.Delegates.IPermissionsProvider>("permissions", _ => new CasbinPermissionsProvider(
            new CasbinPermissionsOptions(
              ModelPath: config["CASBIN_MODEL_PATH"],
              PolicyPath: config["CASBIN_POLICY_PATH"])));
          break;
        case "@molecule/api-import-export-csv":
          services.AddBondFactory<Molecule.Core.Delegates.IImportExportProvider>("import-export", sp => new CsvImportExportProvider(
            sp.GetRequiredService<DatabaseApi>()));
          break;
        case "@molecule/api-paracrine-file":
          services.AddBondFactory<IParacrineProvider>("paracrine", sp => new FileParacrineStore(
            new ParacrineFileConfig(config["PARACRINE_DIR"]),
            clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-realtime-sse":
          services.AddBondFactory<IRealtime>("realtime", sp => new SseRealtimeProvider(
            new SseRealtimeConfig(
              Path: config["REALTIME_SSE_PATH"] ?? "/sse",
              CorsOrigin: config["REALTIME_SSE_CORS_ORIGIN"]),
            clock: sp.GetService<TimeProvider>(),
            logger: sp.GetRequiredService<Bonds>().GetLogger(),
            environment: k => config[k]));
          break;
        case "@molecule/api-realtime-socketio":
          services.AddBondFactory<IRealtime>("realtime", sp => new SocketIoRealtimeProvider(
            new SocketIoRealtimeConfig(
              Path: config["REALTIME_SOCKETIO_PATH"] ?? "/socket.io",
              Namespace: config["REALTIME_SOCKETIO_NAMESPACE"] ?? "/"),
            clock: sp.GetService<TimeProvider>(),
            logger: sp.GetRequiredService<Bonds>().GetLogger()));
          break;
        case "@molecule/api-realtime-yjs":
          services.AddBondFactory<IRealtime>("realtime", sp => new YjsRealtimeProvider(
            new YjsRealtimeConfig(Transport: sp.GetService<IYjsTransport>()),
            clock: sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-database-duckdb":
          services.AddBondFactory<ISqlPool>("database", sp => new DuckDbPool(
            new DuckDbConfig(Path: config["DUCKDB_PATH"], MemoryLimit: config["DUCKDB_MEMORY_LIMIT"]),
            sp.GetService<DatabaseApi>(),
            k => config[k],
            new AnalyticsApi(sp.GetRequiredService<Bonds>())));
          services.AddBondFactory<IDataStore>("datastore", sp => new DuckDbStore(
            sp.GetRequiredService<Bonds>().Require<ISqlPool>("database"),
            sp.GetService<DatabaseApi>(),
            sp.GetRequiredService<Bonds>().GetLogger()));
          break;
        case "@molecule/api-database-motherduck":
          services.AddBondFactory<ISqlPool>("database", sp => new MotherDuckPool(
            new MotherDuckConfig(ConnectionString: config["MOTHERDUCK_DATABASE"], Token: config["MOTHERDUCK_TOKEN"]),
            sp.GetService<DatabaseApi>(),
            k => config[k],
            sp.GetService<Secrets>(),
            new AnalyticsApi(sp.GetRequiredService<Bonds>())));
          services.AddBondFactory<IDataStore>("datastore", sp => MotherDuckStore.CreateStore(
            sp.GetRequiredService<Bonds>().Require<ISqlPool>("database"),
            sp.GetService<DatabaseApi>(),
            sp.GetRequiredService<Bonds>().GetLogger()));
          break;
        case "@molecule/api-database-pglite":
          services.AddBondFactory<ISqlPool>("database", sp => new PglitePool(
            new PgliteConfig(DataDir: config["PGLITE_DATA_DIR"]),
            sp.GetService<DatabaseApi>(),
            k => config[k],
            new AnalyticsApi(sp.GetRequiredService<Bonds>()),
            sp.GetRequiredService<Bonds>().GetLogger()));
          services.AddBondFactory<IDataStore>("datastore", sp => new PgliteStore(
            sp.GetRequiredService<Bonds>().Require<ISqlPool>("database"),
            sp.GetService<DatabaseApi>()));
          break;
        case "@molecule/api-project-archive-external-state-d1":
          services.AddBondFactory<IProjectExternalStateProvider>("project-archive-external-state", sp => new D1ExternalStateArchive(new(
            project => (sp.GetKeyedService<Func<string, Task<string[]?>>>("archive-d1")
              ?? throw new InvalidOperationException("No D1 database name resolver was registered for project archive."))(project),
            WranglerPath: config["WRANGLER_PATH"] ?? "wrangler")), "d1");
          break;
        case "@molecule/api-project-archive-external-state-motherduck":
          services.AddBondFactory<IProjectExternalStateProvider>("project-archive-external-state", sp => new MotherDuckExternalStateArchive(new(
            project => (sp.GetKeyedService<Func<string, Task<string[]?>>>("archive-motherduck")
              ?? throw new InvalidOperationException("No MotherDuck database resolver was registered for project archive."))(project),
            Token: config["MOTHERDUCK_TOKEN"],
            Env: k => config[k])), "motherduck");
          break;
        case "@molecule/api-project-archive-external-state-pglite":
          services.AddBondFactory<IProjectExternalStateProvider>("project-archive-external-state", sp => new PgliteExternalStateArchive(new(
            project => (sp.GetKeyedService<Func<string, Task<string[]?>>>("archive-pglite")
              ?? throw new InvalidOperationException("No PGlite dataDir resolver was registered for project archive."))(project))), "pglite");
          break;
        case "@molecule/api-project-archive-object-storage":
          services.AddBondFactory<IProjectArchiveProvider>("project-archive", sp => new ObjectStorageProjectArchive(new(
            Bonds: sp.GetRequiredService<Bonds>(),
            Clock: sp.GetService<TimeProvider>(),
            Logger: sp.GetRequiredService<Bonds>().GetLogger())));
          break;
        case "@molecule/api-code-sandbox-docker":
          services.AddBondFactory<ICodeSandboxProvider>("code-sandbox", sp => new DockerCodeSandboxProvider(
            configuration: config,
            logger: sp.GetRequiredService<Bonds>().GetLogger(),
            translator: sp.GetRequiredService<Bonds>().Get<ITranslator>("i18n")), "docker");
          break;
        case "@molecule/api-code-sandbox-e2b":
          services.AddBondFactory<ICodeSandboxProvider>("code-sandbox", sp => new E2bCodeSandboxProvider(
            httpClient: sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"),
            configuration: config,
            clock: sp.GetService<TimeProvider>()), "e2b");
          break;
        case "@molecule/api-code-sandbox-flyio":
          services.AddBondFactory<ICodeSandboxProvider>("code-sandbox", sp => new FlyioCodeSandboxProvider(
            httpClient: sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"),
            configuration: config,
            logger: sp.GetRequiredService<Bonds>().GetLogger(),
            translator: sp.GetRequiredService<Bonds>().Get<ITranslator>("i18n"),
            clock: sp.GetService<TimeProvider>()), "flyio");
          break;
        case "@molecule/api-code-sandbox-flyio-sprites":
          services.AddBondFactory<ICodeSandboxProvider>("code-sandbox", sp => new FlyioSpritesCodeSandboxProvider(
            httpClient: sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"),
            configuration: config,
            logger: sp.GetRequiredService<Bonds>().GetLogger(),
            translator: sp.GetRequiredService<Bonds>().Get<ITranslator>("i18n"),
            clock: sp.GetService<TimeProvider>()), "sprites");
          break;
        case "@molecule/api-rate-limit-memory":
          services.AddBondFactory<IRateLimit>("rate-limit", sp => new MemoryRateLimit(sp.GetService<TimeProvider>()));
          break;
        case "@molecule/api-rate-limit-redis":
          services.AddBondFactory<IRateLimit>("rate-limit", sp => new RedisRateLimit(sp.GetRequiredService<IConnectionMultiplexer>(), sp.GetService<TimeProvider>(), failOpen: config["REDIS_RATE_LIMIT_FAIL_MODE"] == "open", logger: sp.GetService<ILogger<RedisRateLimit>>()));
          break;
        case "@molecule/api-cache-redis":
          services.AddBondFactory<ICache>("cache", sp => new RedisCache(sp.GetRequiredService<IConnectionMultiplexer>()));
          break;
        case "@molecule/api-queue-redis":
          services.AddBondFactory<IMessageQueue>("queue", sp => new RedisQueue(sp.GetRequiredService<IConnectionMultiplexer>(), config["REDIS_QUEUE_PREFIX"] ?? "molecule:queue:")); break;
        case "@molecule/api-queue-memory":
          services.AddBondFactory<IMessageQueue>("queue", _ => new MemoryQueue());
          break;
        case "@molecule/api-queue-rabbitmq":
          var factory = new ConnectionFactory();
          if (config["RABBITMQ_URL"] is string url) factory.Uri = new Uri(url);
          else
          {
            factory.HostName = config["RABBITMQ_HOST"] ?? "localhost";
            factory.Port = config.GetValue("RABBITMQ_PORT", 5672);
            factory.UserName = config["RABBITMQ_USER"] ?? "guest";
            factory.Password = config["RABBITMQ_PASSWORD"] ?? "guest";
            factory.VirtualHost = config["RABBITMQ_VHOST"] ?? "/";
          }
          services.AddBondFactory<IMessageQueue>("queue", _ => new RabbitQueue(factory));
          break;
      }
    }
    return services;
  }
}
