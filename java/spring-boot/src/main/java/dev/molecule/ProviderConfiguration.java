package dev.molecule;

import java.io.IOException;
import java.net.URI;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.*;
import org.springframework.core.env.Environment;

@Configuration(proxyBeanMethods = false)
public class ProviderConfiguration {
  @Bean
  @ConditionalOnMissingBean(NotificationCenter.Provider.class)
  @ConditionalOnProperty(name = "molecule.notification-center", havingValue = "database")
  NotificationCenter.Provider databaseNotifications(javax.sql.DataSource source)
      throws java.sql.SQLException {
    var jdbc = new JdbcDatabase(source);
    var db = new Database(new BondRegistry());
    db.setPool(jdbc);
    db.setStore(jdbc);
    jdbc.query(
        "CREATE TABLE IF NOT EXISTS notifications (id VARCHAR(36) PRIMARY KEY,user_id VARCHAR(255) NOT NULL,type TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,\"read\" BOOLEAN NOT NULL,data TEXT,channels TEXT,created_at VARCHAR(24) NOT NULL)",
        java.util.List.of());
    jdbc.query(
        "CREATE TABLE IF NOT EXISTS notification_preferences (id VARCHAR(36) PRIMARY KEY,user_id VARCHAR(255) NOT NULL UNIQUE,email BOOLEAN NOT NULL,push BOOLEAN NOT NULL,sms BOOLEAN NOT NULL,channels TEXT NOT NULL)",
        java.util.List.of());
    return new DatabaseNotifications(db);
  }

  @Bean
  @ConditionalOnMissingBean(Audit.Provider.class)
  @ConditionalOnProperty(name = "molecule.audit", havingValue = "database")
  Audit.Provider databaseAudit(javax.sql.DataSource source, Environment env)
      throws java.sql.SQLException {
    var db = new JdbcDatabase(source);
    var table = env.getProperty("AUDIT_TABLE_NAME", "audit_log");
    var audit = new DatabaseAudit(db, table);
    db.query(
        "CREATE TABLE IF NOT EXISTS \""
            + table
            + "\" (id VARCHAR(36) PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, resource TEXT NOT NULL,resource_id TEXT, details TEXT,ip TEXT,user_agent TEXT,timestamp VARCHAR(24) NOT NULL)",
        java.util.List.of());
    return audit;
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.webhook", havingValue = "queue")
  @ConditionalOnMissingBean(Webhook.Provider.class)
  WebhookDeliveryService queueWebhooks() {
    return new WebhookDeliveryService(WebhookDeliveryService.Config.queue());
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.webhook", havingValue = "http")
  @ConditionalOnMissingBean(Webhook.Provider.class)
  WebhookDeliveryService httpWebhooks() {
    return new WebhookDeliveryService(WebhookDeliveryService.Config.http());
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.emails", havingValue = "ses")
  @ConditionalOnMissingBean(Emails.Transport.class)
  SesEmail sesEmail(Environment env) {
    return new SesEmail(env::getProperty);
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.link-preview", havingValue = "true")
  @ConditionalOnMissingBean(LinkPreview.class)
  LinkPreview linkPreview() {
    return new LinkPreview();
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.oembed", havingValue = "true")
  @ConditionalOnMissingBean(OEmbed.class)
  OEmbed oEmbed() {
    return new OEmbed();
  }

  @Bean
  BondConfiguration.Registration languageTasks(Environment env) {
    return registry -> {
      if (env.getProperty("molecule.ocr", "").equals("llm"))
        Ocr.providers(registry).setProvider(new LlmOcr(registry));
      if (env.getProperty("molecule.ai-decisions.llm", Boolean.class, false))
        Decisions.providers(registry).setProvider("llm", new LlmDecisions(registry));
      var translation = env.getProperty("molecule.ai-translation", "");
      if (translation.equals("llm"))
        Translation.providers(registry).setProvider(new LlmTranslation(registry));
      else if (translation.equals("google") || translation.equals("deepl")) {
        var style = MarkupTokens.Style.valueOf(translation.toUpperCase(java.util.Locale.ROOT));
        var prefix = style == MarkupTokens.Style.GOOGLE ? "GOOGLE_TRANSLATE" : "DEEPL";
        Translation.providers(registry)
            .setProvider(
                new CloudTranslation(
                    registry,
                    new CloudTranslation.Config(
                        style,
                        env.getProperty(prefix + "_API_KEY"),
                        env.getProperty(prefix + "_BASE_URL"),
                        env.getProperty("molecule.deepl.formality"),
                        env.getProperty("molecule.deepl.model-type"))));
      }
      if (env.getProperty("molecule.ai-classification.llm", Boolean.class, false))
        LlmTasks.classifiers(registry).setProvider("llm", new LlmTasks(registry).classifier());
      if (env.getProperty("molecule.ai-rag.llm", Boolean.class, false))
        LlmTasks.retrieval(registry).setProvider("llm", new LlmTasks(registry).rag());
      if (env.getProperty("molecule.ai-summarization.llm", Boolean.class, false))
        Summarization.providers(registry).setProvider("llm", new LlmSummarizer(registry));
    };
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.geolocation")
  BondConfiguration.Registration geoFeeds(Environment env) {
    var id = env.getRequiredProperty("molecule.geolocation");
    return registry -> {
      if (id.equals("molecule")) return;
      var service = GeoFeeds.Service.valueOf(id.toUpperCase(java.util.Locale.ROOT));
      var prefix = service == GeoFeeds.Service.GOOGLE ? "GOOGLE_MAPS" : service.name();
      var credential =
          switch (service) {
            case GOOGLE -> env.getProperty("GOOGLE_MAPS_API_KEY");
            case MAPBOX -> env.getProperty("MAPBOX_ACCESS_TOKEN");
            default -> null;
          };
      var config =
          new GeoFeeds.Config(
              env.getProperty(prefix + "_BASE_URL"),
              env.getProperty(prefix + "_LANG"),
              null,
              null,
              null,
              env.getProperty("NOMINATIM_USER_AGENT"),
              env.getProperty("NOMINATIM_EMAIL"),
              null,
              null,
              credential);
      new Geolocation(registry)
          .setProvider(new GeoFeeds(registry, service, config, java.time.Clock.systemUTC()));
    };
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.payments", havingValue = "stripe")
  BondConfiguration.Registration stripePayments(Environment env) {
    var settings = new java.util.LinkedHashMap<String, String>();
    for (var k :
        java.util.List.of(
            "STRIPE_SECRET_KEY",
            "STRIPE_WEBHOOK_SECRET",
            "STRIPE_CONNECT_WEBHOOK_SECRET",
            "APP_ORIGIN",
            "ORIGIN",
            "PAYMENTS_PLAN_UPDATED_PATH",
            "PAYMENTS_CHECKOUT_CANCEL_PATH"))
      if (env.containsProperty(k)) settings.put(k, env.getProperty(k));
    return registry -> {
      var stripe = new StripePayments(registry, settings, java.time.Clock.systemUTC());
      registry.bond("payments", "stripe", new Billing.Provider(stripe, stripe, stripe, stripe));
    };
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.payments", havingValue = "paypal")
  BondConfiguration.Registration payPal(Environment env) {
    var settings = new java.util.LinkedHashMap<String, String>();
    for (var k :
        java.util.List.of(
            "PAYPAL_CLIENT_ID",
            "PAYPAL_CLIENT_SECRET",
            "PAYPAL_BASE_URL",
            "PAYPAL_WEBHOOK_ID",
            "APP_ORIGIN",
            "ORIGIN",
            "PAYMENTS_PLAN_UPDATED_PATH",
            "PAYMENTS_CHECKOUT_CANCEL_PATH"))
      if (env.containsProperty(k)) settings.put(k, env.getProperty(k));
    return registry -> {
      var paypal = new PayPal(registry, settings, java.time.Clock.systemUTC());
      registry.bond("payments", "paypal", new Billing.Provider(paypal, paypal, null, paypal));
    };
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.payments", havingValue = "google")
  BondConfiguration.Registration googlePlay(Environment env) {
    var settings = new java.util.LinkedHashMap<String, String>();
    for (var k : java.util.List.of("GOOGLE_PLAY_PACKAGE_NAME", "GOOGLE_API_SERVICE_KEY_OBJECT"))
      if (env.containsProperty(k)) settings.put(k, env.getProperty(k));
    return registry ->
        registry.bond(
            "payments",
            "google",
            new Billing.Provider(
                null, null, null, new GooglePlay(registry, settings, java.time.Clock.systemUTC())));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.payments", havingValue = "apple")
  BondConfiguration.Registration appStore(Environment env) {
    var settings = new java.util.LinkedHashMap<String, String>();
    for (var k :
        java.util.List.of(
            "APPLE_SHARED_SECRET", "APPLE_IAP_BUNDLE_ID", "APPLE_ALLOW_SANDBOX_RECEIPTS"))
      if (env.containsProperty(k)) settings.put(k, env.getProperty(k));
    return registry ->
        registry.bond(
            "payments",
            "apple",
            new Billing.Provider(
                null,
                null,
                null,
                new ApplePurchases(registry, settings, java.time.Clock.systemUTC())));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.payments", havingValue = "revenuecat")
  BondConfiguration.Registration revenueCat(Environment env) {
    var settings = new java.util.LinkedHashMap<String, String>();
    for (var k :
        java.util.List.of(
            "REVENUECAT_SECRET_API_KEY",
            "REVENUECAT_BASE_URL",
            "REVENUECAT_WEBHOOK_AUTHORIZATION",
            "REVENUECAT_WEBHOOK_SIGNING_SECRET",
            "REVENUECAT_WEBHOOK_TOLERANCE_SECONDS",
            "REVENUECAT_ALLOW_SANDBOX"))
      if (env.containsProperty(k)) settings.put(k, env.getProperty(k));
    return registry ->
        registry.bond(
            "payments",
            "revenuecat",
            new Billing.Provider(
                null, null, null, new RevenueCat(registry, settings, java.time.Clock.systemUTC())));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.payments", havingValue = "capture")
  @ConditionalOnMissingBean(PaymentCapture.class)
  PaymentCapture capturedBilling(Environment env) {
    if (env.matchesProfiles("prod", "production")
        || "production".equals(env.getProperty("NODE_ENV")))
      throw new IllegalStateException("Payment capture is disabled in production");
    var settings = new java.util.LinkedHashMap<String, String>();
    for (var k :
        java.util.List.of(
            "APP_ORIGIN",
            "ORIGIN",
            "PORT",
            "PAYMENTS_PLAN_UPDATED_PATH",
            "PAYMENTS_CHECKOUT_CANCEL_PATH",
            "PAYMENTS_BILLING_RETURN_PATH"))
      if (env.containsProperty(k)) settings.put(k, env.getProperty(k));
    return new PaymentCapture(
        java.util.Map.of(),
        java.time.Clock.systemUTC(),
        env.getProperty("molecule.payments.name", "stripe"),
        new Payments(settings),
        env.getProperty("molecule.payments.auto-complete", Boolean.class, true),
        false);
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.payments", havingValue = "capture")
  BondConfiguration.Registration captureRegistration(PaymentCapture provider, Environment env) {
    return registry ->
        registry.bond(
            "payments", env.getProperty("molecule.payments.name", "stripe"), provider.billing());
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.crypto-prices")
  @ConditionalOnMissingBean(CryptoPrices.Provider.class)
  BondConfiguration.Registration cryptoFeed(Environment env) {
    var feed =
        switch (env.getRequiredProperty("molecule.crypto-prices")) {
          case "coingecko" -> CryptoFeeds.Feed.COINGECKO;
          case "coinmarketcap" -> CryptoFeeds.Feed.COINMARKETCAP;
          default -> throw new IllegalArgumentException("Unknown crypto price provider");
        };
    return registry ->
        new CryptoPrices(registry)
            .setProvider(
                new CryptoFeeds(
                    registry,
                    feed,
                    env.getProperty(feed.name() + "_API_KEY"),
                    env.getProperty(feed.name() + "_BASE_URL"),
                    10000,
                    java.time.Clock.systemUTC()));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.equity-prices")
  @ConditionalOnMissingBean(EquityPrices.Provider.class)
  BondConfiguration.Registration equityFeed(Environment env) {
    var feed =
        switch (env.getRequiredProperty("molecule.equity-prices")) {
          case "alpha-vantage" -> EquityFeeds.Feed.ALPHA_VANTAGE;
          case "iex" -> EquityFeeds.Feed.IEX;
          case "polygon" -> EquityFeeds.Feed.POLYGON;
          default -> throw new IllegalArgumentException("Unknown equity price provider");
        };
    return registry ->
        new EquityPrices(registry)
            .setProvider(
                new EquityFeeds(
                    registry,
                    feed,
                    env.getProperty(feed.name() + "_API_KEY"),
                    env.getProperty(feed.name() + "_BASE_URL"),
                    10000,
                    java.time.Clock.systemUTC()));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.weather")
  @ConditionalOnMissingBean(Weather.Provider.class)
  BondConfiguration.Registration weatherFeed(Environment env) {
    var feed =
        switch (env.getRequiredProperty("molecule.weather")) {
          case "openweather" -> WeatherFeeds.Feed.OPENWEATHER;
          case "open-meteo" -> WeatherFeeds.Feed.OPEN_METEO;
          default -> throw new IllegalArgumentException("Unknown weather provider");
        };
    return registry ->
        new Weather(registry)
            .setProvider(
                new WeatherFeeds(
                    registry,
                    feed,
                    env.getProperty(
                        feed == WeatherFeeds.Feed.OPENWEATHER
                            ? "OPENWEATHER_API_KEY"
                            : "OPEN_METEO_API_KEY")));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.fx-rates")
  @ConditionalOnMissingBean(FxRates.Provider.class)
  BondConfiguration.Registration fxProvider(Environment env) {
    var feed =
        switch (env.getRequiredProperty("molecule.fx-rates")) {
          case "openexchange" -> ExchangeRates.Feed.OPENEXCHANGE;
          case "ecb" -> ExchangeRates.Feed.ECB;
          default -> throw new IllegalArgumentException("Unknown FX rates provider");
        };
    return registry ->
        new FxRates(registry)
            .setProvider(new ExchangeRates(registry, feed, env.getProperty("OPENEXCHANGE_APP_ID")));
  }

  @Bean
  @ConditionalOnMissingBean(Uploads.Provider.class)
  @ConditionalOnProperty(name = "molecule.uploads", havingValue = "filesystem")
  Uploads.Provider fileUploads(Environment env) throws IOException {
    return new FileUploads(java.nio.file.Path.of(env.getProperty("FILE_UPLOAD_PATH", "uploads")));
  }

  @Bean
  @ConditionalOnMissingBean(Uploads.Provider.class)
  @ConditionalOnProperty(name = "molecule.uploads", havingValue = "s3")
  Uploads.Provider s3Uploads(Environment env) {
    String region = env.getProperty("AWS_S3_REGION", env.getProperty("AWS_REGION", "us-east-1"));
    String endpoint =
        env.getProperty(
            "AWS_S3_ENDPOINT",
            env.getProperty("AWS_ENDPOINT_URL_S3", "https://s3." + region + ".amazonaws.com"));
    String bucket = env.getProperty("AWS_S3_BUCKET", env.getProperty("BUCKET_NAME", ""));
    if (bucket.isBlank()) throw new IllegalStateException("S3 bucket is not set");
    var client =
        io.minio.MinioClient.builder()
            .endpoint(endpoint)
            .region(region)
            .credentials(
                env.getRequiredProperty("AWS_ACCESS_KEY_ID"),
                env.getRequiredProperty("AWS_SECRET_ACCESS_KEY"))
            .build();
    return new S3Uploads(client, bucket, env.getProperty("molecule.uploads.prefix", ""));
  }

  @Bean
  BondConfiguration.Registration monitoringRegistration(
      ObjectProvider<Monitoring.Provider> provider, Environment env) {
    return registry -> {
      var value = provider.getIfAvailable();
      if (value == null && "default".equals(env.getProperty("molecule.monitoring")))
        value =
            new DefaultMonitoring(
                registry,
                env.getProperty("molecule.monitoring.timeout", Long.class, 10000L),
                java.time.Clock.systemUTC());
      if (value != null) new Monitoring(registry).setProvider(value);
    };
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.deploy-rollout", havingValue = "default")
  @ConditionalOnMissingBean(DeployRollout.Provider.class)
  DefaultRollout defaultRollout() {
    return new DefaultRollout();
  }

  @Bean
  BondConfiguration.Registration rolloutRegistration(
      ObjectProvider<DeployRollout.Provider> provider) {
    return registry ->
        provider.ifAvailable(value -> new DeployRollout(registry).setProvider(value));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.content", havingValue = "markdown")
  @ConditionalOnMissingBean(Content.Provider.class)
  MarkdownContent markdown() {
    return new MarkdownContent();
  }

  @Bean
  BondConfiguration.Registration contentRegistration(ObjectProvider<Content.Provider> provider) {
    return registry -> provider.ifAvailable(value -> new Content(registry).setProvider(value));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.upstream-balancer", havingValue = "default")
  @ConditionalOnMissingBean(UpstreamBalancer.Provider.class)
  DefaultBalancer defaultBalancer() {
    return new DefaultBalancer();
  }

  @Bean
  BondConfiguration.Registration balancerRegistration(
      ObjectProvider<UpstreamBalancer.Provider> provider) {
    return registry ->
        provider.ifAvailable(value -> new UpstreamBalancer(registry).setProvider(value));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.ai-embeddings", havingValue = "openai")
  @ConditionalOnMissingBean
  Embeddings openAiEmbeddings(Environment env) {
    return new OpenAiEmbeddings(
        env.getProperty("OPENAI_BASE_URL"),
        env.getProperty("OPENAI_API_KEY"),
        env.getProperty("molecule.ai-embeddings.model"),
        env.getProperty("molecule.ai-embeddings.dimensions", Integer.class),
        env.getProperty("molecule.ai-embeddings.batch", Integer.class, 2048));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.ai-vector-store")
  @ConditionalOnMissingBean
  VectorStore vectorStore(Environment env, ObjectProvider<javax.sql.DataSource> source) {
    return switch (env.getRequiredProperty("molecule.ai-vector-store")) {
      case "memory" -> new MemoryVectors();
      case "pgvector" ->
          new PgVectors(
              source.getObject(),
              env.getProperty("PGVECTOR_SCHEMA", "public"),
              env.getProperty("PGVECTOR_TABLE_PREFIX", "mol_vectors_"),
              VectorStore.Metric.cosine);
      case "chroma" ->
          new Chroma(
              URI.create(env.getProperty("CHROMA_URL", "http://localhost:8000")),
              env.getProperty("CHROMA_TENANT", "default_tenant"),
              env.getProperty("CHROMA_DATABASE", "default_database"),
              env.getProperty("CHROMA_COLLECTION_PREFIX", "mol_"),
              VectorStore.Metric.cosine,
              env.getProperty("CHROMA_API_KEY"));
      default -> throw new IllegalArgumentException("Unknown vector store");
    };
  }

  @Bean
  BondConfiguration.Registration vectorProviders(
      ObjectProvider<VectorStore> store, ObjectProvider<Embeddings> embeddings) {
    return registry -> {
      store.ifAvailable(value -> registry.bond("ai-vector-store", value));
      embeddings.ifAvailable(value -> registry.bond("ai-embeddings", value));
    };
  }

  @Bean
  BondConfiguration.Registration moderationStore(
      ObjectProvider<ModerationPipeline.AuditStore> store) {
    return registry -> store.ifAvailable(value -> registry.bond("moderation-audit", value));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.notifications.slack", havingValue = "true")
  NotificationChannel slack(Environment env) {
    return new NotificationChannel(
        NotificationChannel.Kind.slack, env.getProperty("NOTIFICATIONS_SLACK_WEBHOOK_URL"), null);
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.notifications.webhook", havingValue = "true")
  NotificationChannel webhook(Environment env) {
    return new NotificationChannel(
        NotificationChannel.Kind.webhook,
        env.getProperty("NOTIFICATIONS_WEBHOOK_URL"),
        env.getProperty("NOTIFICATIONS_WEBHOOK_SECRET"));
  }

  @Bean
  BondConfiguration.Registration notificationBinding(
      ObjectProvider<Notifications.Provider> providers) {
    return registry ->
        providers
            .orderedStream()
            .forEach(
                provider -> new Notifications(registry).setProvider(provider.name(), provider));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.sitemap", havingValue = "xml")
  @ConditionalOnMissingBean
  Sitemap.Provider xmlSitemap(Environment env) {
    return new XmlSitemap(
        env.getProperty("molecule.sitemap.pretty", Boolean.class, false),
        env.getProperty("molecule.sitemap.xsl-url"));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.encryption")
  @ConditionalOnMissingBean
  Encryption.Provider encryption(Environment env) {
    var key = env.getRequiredProperty("ENCRYPTION_KEY");
    return switch (env.getRequiredProperty("molecule.encryption")) {
      case "aes" -> new AesEncryption(key);
      case "webcrypto" -> new WebCrypto(key);
      default -> throw new IllegalArgumentException("Unknown encryption bond");
    };
  }

  @Bean
  BondConfiguration.Registration encryptionBinding(ObjectProvider<Encryption.Provider> provider) {
    return registry -> provider.ifAvailable(value -> new Encryption(registry).setProvider(value));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.audit", havingValue = "file")
  @ConditionalOnMissingBean
  Audit.Provider fileAudit(Environment env) {
    return new FileAudit(
        java.nio.file.Path.of(env.getProperty("AUDIT_LOG_DIRECTORY", "./audit-logs")),
        env.getProperty("AUDIT_MAX_FILE_SIZE", Long.class, 10485760L),
        env.getProperty("AUDIT_FILE_PREFIX", "audit"));
  }

  @Bean
  BondConfiguration.Registration auditBinding(ObjectProvider<Audit.Provider> provider) {
    return registry -> provider.ifAvailable(value -> new Audit(registry).setProvider(value));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.error-tracking", havingValue = "console")
  BondConfiguration.Registration consoleTracking() {
    return registry -> new ErrorTracking(registry).setProvider(new ErrorTracking.Console(registry));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.permissions", havingValue = "custom")
  @ConditionalOnMissingBean
  Permissions.Provider permissions(Environment env) {
    return new CustomPermissions(
        env.getProperty("molecule.permissions.wildcards", Boolean.class, true));
  }

  @Bean
  BondConfiguration.Registration permissionBinding(ObjectProvider<Permissions.Provider> provider) {
    return registry -> provider.ifAvailable(value -> new Permissions(registry).setProvider(value));
  }

  private static AxiomIngester axiom(Environment env) {
    var stamp = new java.util.LinkedHashMap<String, Object>();
    for (String key : java.util.List.of("env", "service", "region", "version")) {
      var value = env.getProperty("molecule.axiom." + key);
      if (value == null && key.equals("env")) value = env.getProperty("NODE_ENV");
      if (value != null && !value.isEmpty()) stamp.put(key, value);
    }
    var cfg =
        new AxiomIngester.Config(
            env.getProperty("AXIOM_TOKEN"),
            env.getProperty("AXIOM_DATASET"),
            env.getProperty("AXIOM_ORG_ID"),
            env.getProperty("AXIOM_EDGE_URL"),
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            stamp);
    return new AxiomIngester(cfg, java.time.Clock.systemUTC(), null, System.err::println);
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.logger")
  @ConditionalOnMissingBean
  Logging.Logger logger(Environment env) {
    return switch (env.getRequiredProperty("molecule.logger")) {
      case "console" -> Logging.consoleLogger();
      case "axiom" ->
          new AxiomLogger(
              axiom(env),
              Logging.consoleLogger(),
              Logging.Level.parse(env.getProperty("molecule.axiom.level")),
              !"object".equals(env.getProperty("molecule.axiom.fields-mode")));
      case "loglevel" -> new Logging.LogLevel().provider();
      default -> throw new IllegalArgumentException("Unknown logger bond");
    };
  }

  @Bean
  BondConfiguration.Registration loggerRegistration(ObjectProvider<Logging.Logger> logger) {
    return registry -> logger.ifAvailable(value -> registry.bond("logger", value));
  }

  @Bean
  @ConditionalOnMissingBean
  RateLimit.Limiter rateLimit(Environment env) {
    return switch (env.getProperty("molecule.rate-limit", "memory")) {
      case "memory" -> MemoryRateLimit.perBucket(java.time.Clock.systemUTC());
      case "redis" ->
          new RedisRateLimit(
              env.getProperty("REDIS_URL", "redis://localhost:6379"),
              "open".equals(env.getProperty("REDIS_RATE_LIMIT_FAIL_MODE")));
      default -> throw new IllegalArgumentException("Unknown rate limit bond");
    };
  }

  @Bean
  BondConfiguration.Registration rateLimitBinding(RateLimit.Limiter limiter) {
    return registry -> new RateLimit(registry).setProvider(limiter);
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.cache")
  @ConditionalOnMissingBean
  Cache cache(Environment env) throws IOException {
    var prefix = env.getProperty("CACHE_KEY_PREFIX", "molecule:");
    return switch (env.getRequiredProperty("molecule.cache")) {
      case "memory" -> new MemoryCache();
      case "redis" -> Caches.redis(URI.create(env.getRequiredProperty("REDIS_URL")), prefix);
      case "memcached" -> Caches.memcached(env.getRequiredProperty("MEMCACHED_SERVERS"), prefix);
      default -> throw new IllegalArgumentException("Unknown cache bond");
    };
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.queue")
  @ConditionalOnMissingBean
  MessageQueue queue(Environment env) throws Exception {
    return switch (env.getRequiredProperty("molecule.queue")) {
      case "memory" -> Queues.memory();
      case "sqs" ->
          new SqsQueues(
              env.getProperty("AWS_REGION"),
              env.getProperty("SQS_ENDPOINT"),
              env.getProperty("molecule.sqs.auto-create", Boolean.class, false),
              null);
      case "rabbitmq" -> Queues.rabbit(URI.create(env.getRequiredProperty("RABBITMQ_URL")));
      default -> throw new IllegalArgumentException("Unknown queue bond");
    };
  }

  @Bean
  @ConditionalOnMissingBean
  RemoteBonds.Transport transport() {
    return RemoteBonds.http();
  }

  @Bean
  @ConditionalOnMissingBean
  RemoteBonds.Secrets secrets(Environment env, RemoteBonds.Transport transport) {
    return RemoteBonds.secrets(env.getProperty("molecule.secrets", "env"), env, transport);
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.analytics")
  @ConditionalOnMissingBean(Analytics.Sink.class)
  Analytics.Sink analytics(Environment env, RemoteBonds.Transport transport) {
    if ("http".equals(env.getProperty("molecule.analytics")))
      return new HttpAnalytics(
          env.getProperty("MOLECULE_ANALYTICS_URL"),
          env.getProperty("molecule.analytics.source"),
          null,
          null,
          java.time.Clock.systemUTC());
    if ("axiom".equals(env.getProperty("molecule.analytics")))
      return new AxiomAnalytics(axiom(env), java.time.Clock.systemUTC());
    return RemoteBonds.analytics(env.getRequiredProperty("molecule.analytics"), env, transport);
  }

  @Bean
  BondConfiguration.Registration messaging(
      Environment env,
      RemoteBonds.Transport http,
      ObjectProvider<Emails.Transport> mail,
      ObjectProvider<Sms.Provider> sms,
      ObjectProvider<Activity.Sink> sink) {
    return registry -> {
      sink.ifAvailable(value -> new Activity(registry).setSink(value));
      var activity = new Activity(registry);
      if (!activity.hasSink() && env.containsProperty("molecule.activity"))
        activity.setSink(
            switch (env.getRequiredProperty("molecule.activity")) {
              case "console" -> ActivitySinks.console(registry.getLogger());
              case "http" ->
                  ActivitySinks.http(
                      registry.getLogger(),
                      env.getProperty("MOLECULE_ACTIVITY_URL"),
                      env.getProperty("MOLECULE_VAULT_TOKEN"),
                      env.getProperty("MOLECULE_APP_ID"));
              default -> throw new IllegalArgumentException("Unknown activity bond");
            });
      var capture = new Capture(registry);
      if ("ses".equals(env.getProperty("molecule.emails-inbound")))
        new EmailsInbound(registry)
            .setProvider(
                new SesInbound(
                    registry,
                    env.getProperty("AWS_SES_INBOUND_TOPIC_ARN"),
                    env.getProperty("AWS_SES_INBOUND_ACCOUNT_ID")));
      if ("agentmail".equals(env.getProperty("molecule.emails-inbound")))
        new EmailsInbound(registry)
            .setProvider(
                new AgentMailInbound(
                    new Http(registry),
                    java.time.Clock.systemUTC(),
                    env.getProperty("AGENTMAIL_API_KEY"),
                    env.getProperty("AGENTMAIL_WEBHOOK_SECRET"),
                    env.getProperty("AGENTMAIL_BASE_URL"),
                    env.getProperty("AGENTMAIL_INBOX_ID"),
                    env.getProperty("AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS", Long.class, 300L)));
      if ("mailgun".equals(env.getProperty("molecule.emails-inbound"))) {
        var signingKey = env.getProperty("MAILGUN_WEBHOOK_SIGNING_KEY");
        if (signingKey == null || signingKey.isBlank())
          signingKey = env.getProperty("MAILGUN_API_KEY");
        new EmailsInbound(registry)
            .setProvider(
                new MailgunInbound(
                    registry,
                    java.time.Clock.systemUTC(),
                    signingKey,
                    env.getProperty("MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS", Long.class, 300L)));
      }
      var provider = mail.getIfAvailable();
      var selection = env.getProperty("molecule.emails");
      if (provider == null && selection != null)
        provider =
            selection.equals("capture")
                ? capture.email(null)
                : selection.equals("mailgun")
                    ? new Mailgun(env::getProperty)
                    : selection.equals("sendmail")
                        ? new Sendmail(env.getProperty("SENDMAIL_PATH"))
                        : new EmailHttp(selection, env::getProperty, registry);
      if (provider != null) {
        registry.bond("email", provider);
        registry.bond("emails", provider);
      }
      var text = sms.getIfAvailable();
      var smsSelection = env.getProperty("molecule.sms");
      if (text == null && smsSelection != null)
        text =
            smsSelection.equals("capture")
                ? capture.sms(null)
                : new SmsBonds(smsSelection, env, SmsBonds.http());
      if (text != null) new Sms(registry).setProvider(text);
    };
  }

  @Bean
  BondConfiguration.Registration providers(
      ObjectProvider<Cache> cache,
      ObjectProvider<MessageQueue> queue,
      ObjectProvider<Analytics.Sink> analytics,
      RemoteBonds.Secrets secrets) {
    return registry -> {
      cache.ifAvailable(value -> registry.bond("cache", value));
      queue.ifAvailable(value -> registry.bond("queue", value));
      analytics.ifAvailable(value -> registry.bond("analytics", value));
      registry.bond("secrets", secrets);
    };
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.search", havingValue = "meilisearch")
  @ConditionalOnMissingBean(SearchService.Provider.class)
  Search meiliSearch(Environment env) {
    return SearchBonds.meili(
        URI.create(env.getProperty("MEILISEARCH_URL", "http://localhost:7700")),
        env.getProperty("MEILISEARCH_API_KEY", ""),
        env.getProperty("molecule.search.task-timeout-ms", Long.class, 30000L));
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.search", havingValue = "typesense")
  @ConditionalOnMissingBean(SearchService.Provider.class)
  Search typesenseSearch(Environment env) {
    String url = env.getProperty("TYPESENSE_URL");
    if (url == null || url.isBlank()) {
      String protocol = env.getProperty("TYPESENSE_PROTOCOL", "http");
      String host = env.getProperty("TYPESENSE_HOST", "localhost");
      String port = env.getProperty("TYPESENSE_PORT", "8108");
      url = protocol + "://" + host + ":" + port;
    }
    return SearchBonds.typesense(URI.create(url), env.getProperty("TYPESENSE_API_KEY", ""));
  }

  @Bean
  BondConfiguration.Registration searchBond(
      ObjectProvider<SearchService.Provider> search, Environment env) {
    return registry -> {
      var provider = search.getIfAvailable();
      if (provider == null)
        provider =
            switch (env.getProperty("molecule.search", "")) {
              case "" -> null;
              case "sqlite" -> new SqliteSearch(registry);
              case "postgres" ->
                  new PostgresSearch(
                      registry,
                      env.getProperty("molecule.search.config"),
                      env.getProperty("molecule.search.table-prefix"),
                      env.getProperty("molecule.search.gin", Boolean.class, true));
              default -> throw new IllegalArgumentException("Unknown search bond");
            };
      if (provider != null) registry.bond("search", provider);
    };
  }

  @Bean
  @ConditionalOnProperty(name = "molecule.ai")
  @ConditionalOnMissingBean
  Ai.Provider aiProvider(Environment env) {
    return new AiBonds(env.getRequiredProperty("molecule.ai"), env, AiBonds.http());
  }

  @Bean
  BondConfiguration.Registration aiProviders(ObjectProvider<Ai.Provider> providers) {
    return registry -> {
      var list = providers.orderedStream().toList();
      if (!list.isEmpty()) {
        var ai = new Ai(registry);
        list.forEach(provider -> ai.setProvider(provider.name(), provider));
        registry.bond("ai-registry", ai);
      }
    };
  }

  @Bean
  @ConditionalOnMissingBean
  Config.Provider configProvider() {
    return new EnvConfig(new java.util.concurrent.ConcurrentHashMap<>(System.getenv()));
  }

  @Bean
  BondConfiguration.Registration configRegistration(Config.Provider config) {
    return registry -> registry.bond("config", config);
  }
}
