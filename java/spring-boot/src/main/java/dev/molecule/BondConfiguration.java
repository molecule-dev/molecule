package dev.molecule;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class BondConfiguration {
  @Bean
  Registration domainProviders(
      org.springframework.beans.factory.ListableBeanFactory beans,
      org.springframework.core.env.Environment env) {
    return registry -> {
      beans
          .getBeanProvider(Uploads.Provider.class)
          .ifAvailable(provider -> new Uploads(registry).setProvider(provider));
      java.util.function.Supplier<Broker> broker =
          () ->
              new Broker(
                  new Http(registry),
                  env.getProperty("MOLECULE_API_KEY"),
                  env.getProperty("MOLECULE_SERVICES_URL"),
                  null);
      if ("molecule".equals(env.getProperty("molecule.ai-translation")))
        Translation.providers(registry).setProvider(new BrokerTranslation(broker.get()));
      beans
          .getBeanProvider(Translation.class)
          .ifAvailable(provider -> Translation.providers(registry).setProvider(provider));
      String classifier = env.getProperty("molecule.content-classifier", "");
      switch (classifier) {
        case "openai" ->
            registry.bond(
                "content-classifier",
                ContentClassifier.openAi(
                    new Http(registry),
                    env.getProperty("OPENAI_API_KEY"),
                    env.getProperty("OPENAI_BASE_URL"),
                    null,
                    30000));
        case "molecule" ->
            registry.bond("content-classifier", ContentClassifier.hosted(broker.get()));
        default -> {}
      }
      beans
          .getBeanProvider(ContentClassifier.class)
          .ifAvailable(value -> registry.bond("content-classifier", value));
      if ("brave".equals(env.getProperty("molecule.web-search")))
        new WebSearch(registry)
            .setProvider(new BraveSearch(registry, env.getProperty("BRAVE_SEARCH_API_KEY")));
      if ("molecule".equals(env.getProperty("molecule.web-search")))
        new WebSearch(registry).setProvider(broker.get().webSearch());
      beans
          .getBeanProvider(WebSearch.Provider.class)
          .ifAvailable(provider -> new WebSearch(registry).setProvider(provider));
      if ("molecule".equals(env.getProperty("molecule.geolocation")))
        registry.bond("geolocation", broker.get().geolocation());
      if ("molecule".equals(env.getProperty("molecule.push-notifications")))
        new PushNotifications(registry).setProvider(new BrokerPush(broker.get()));
      if (env.getProperty("molecule.ai-decisions.molecule", Boolean.class, false))
        Decisions.providers(registry).setProvider("molecule", broker.get().decisions());
      if ("molecule".equals(env.getProperty("molecule.web-content")))
        registry.bond("web-content", new BrokerContent(broker.get()));
      if ("molecule".equals(env.getProperty("molecule.ai-image-generation")))
        registry.bond("ai-image-generation", new BrokerImages(broker.get()));
      beans
          .getBeanProvider(ImagePipeline.Generator.class)
          .ifAvailable(provider -> registry.bond("ai-image-generation", provider));
      if ("molecule".equals(env.getProperty("molecule.ai-speech")))
        Speech.providers(registry).setProvider(new BrokerSpeech(broker.get(), null, null));
      beans
          .getBeanProvider(Speech.Provider.class)
          .ifAvailable(provider -> Speech.providers(registry).setProvider(provider));
      java.util.function.Supplier<Broker> restricted =
          () ->
              Broker.restricted(
                  new Http(registry),
                  env.getProperty("MOLECULE_API_KEY"),
                  env.getProperty("MOLECULE_SERVICES_URL"),
                  null);
      if (env.getProperty("molecule.ai-summarization.molecule", Boolean.class, false))
        Summarization.providers(registry)
            .setProvider("molecule", new BrokerSummarization(restricted.get()));
      beans
          .getBeanProvider(Summarization.Provider.class)
          .orderedStream()
          .forEach(
              provider -> Summarization.providers(registry).setProvider(provider.name(), provider));
      if ("molecule".equals(env.getProperty("molecule.ai-embeddings")))
        registry.bond(
            "ai-embeddings",
            new BrokerEmbeddings(
                restricted.get(),
                env.getProperty("molecule.ai-embeddings.model"),
                env.getProperty("molecule.ai-embeddings.dimensions", Integer.class)));
      if ("molecule".equals(env.getProperty("molecule.ocr")))
        Ocr.providers(registry).setProvider(new BrokerDocuments(restricted.get()));
      beans
          .getBeanProvider(Ocr.Provider.class)
          .ifAvailable(provider -> Ocr.providers(registry).setProvider(provider));
      if ("molecule".equals(env.getProperty("molecule.document-text")))
        new DocumentText(registry).setProvider(new BrokerDocuments(restricted.get()));
      if ("molecule".equals(env.getProperty("molecule.pdf")))
        registry.bond("pdf", new BrokerPdf(broker.get()));
      if ("molecule".equals(env.getProperty("molecule.image")))
        registry.bond("image", new BrokerTransform(broker.get()));
      if ("molecule".equals(env.getProperty("molecule.screenshots")))
        new Screenshots(registry).setProvider(new BrokerScreenshots(broker.get()));
      if ("otplib".equals(env.getProperty("molecule.two-factor")))
        new TwoFactor(registry).setProvider(new Totp());
      beans
          .getBeanProvider(TwoFactor.Provider.class)
          .ifAvailable(provider -> new TwoFactor(registry).setProvider(provider));
      var i18n = beans.getBeanProvider(I18n.Provider.class).getIfAvailable();
      if (i18n == null && "simple".equals(env.getProperty("molecule.i18n")))
        i18n = new SimpleI18n(env.getProperty("molecule.locale", "en"), true);
      var translator = new I18n(registry);
      if (i18n != null) translator.setProvider(i18n);
      beans
          .getBeanProvider(LocaleCatalog.class)
          .orderedStream()
          .forEach(translator::registerLocaleModule);
      beans
          .getBeanProvider(Entitlements.TierRegistry.class)
          .ifAvailable(tiers -> new Entitlements(registry).setProvider(tiers));
      var uptime = beans.getBeanProvider(Uptime.Provider.class).getIfAvailable();
      if (uptime == null && "molecule".equals(env.getProperty("molecule.uptime")))
        uptime = new BrokerUptime(broker.get());
      if (uptime == null && "fetch".equals(env.getProperty("molecule.uptime")))
        uptime = new UptimeFetch();
      if (uptime != null) new Uptime(registry).setProvider(uptime);
      var transcripts = beans.getBeanProvider(AgentTranscript.Reader.class).getIfAvailable();
      if (transcripts == null)
        transcripts =
            switch (env.getProperty("molecule.agent-transcript", "")) {
              case "pi" -> SessionTranscripts.PI;
              case "cline" -> SessionTranscripts.CLINE;
              case "codex" -> CodexTranscript.CODEX;
              case "gemini-cli" -> GeminiTranscript.GEMINI;
              case "claude-code" -> ClaudeTranscript.CLAUDE;
              case "autodetect" -> TranscriptReaders.AUTO;
              case "aider" -> ChatTranscripts.AIDER;
              case "opencode" -> JsonTranscripts.OPENCODE;
              case "copilot-chat" -> JsonTranscripts.COPILOT;
              case "cursor" -> ChatTranscripts.CURSOR;
              case "markdown-chat" -> ChatTranscripts.MARKDOWN;
              case "molecule-ide" -> ChatTranscripts.MOLECULE;
              default -> null;
            };
      if (transcripts != null) new AgentTranscript(registry).setProvider(transcripts);
      for (var service : Decisions.Service.values()) {
        if (!env.getProperty("molecule.ai-decisions." + service.key(), Boolean.class, false))
          continue;
        var prefix =
            service == Decisions.Service.liquid_d1
                ? "LIQUID"
                : service == Decisions.Service.jev
                    ? "TYPESAFE"
                    : service.name().toUpperCase(java.util.Locale.ROOT);
        var config =
            new Decisions.Config(
                env.getProperty(
                    prefix
                        + (service == Decisions.Service.jev
                                || service == Decisions.Service.liquid_d1
                            ? "_BASE_URL"
                            : "_URL")),
                env.getProperty(prefix + "_API_KEY"),
                null,
                null,
                null,
                null);
        Decisions.providers(registry)
            .setProvider(
                service.key(),
                new Decisions.SystemOne(
                    service,
                    config,
                    new Http(registry),
                    service == Decisions.Service.liquid_d1
                        ? env.getProperty("LIQUID_DECISIONS_URL")
                        : null));
      }
      beans
          .getBeanProvider(Decisions.Provider.class)
          .orderedStream()
          .forEach(
              provider -> Decisions.providers(registry).setProvider(provider.name(), provider));
      var oauth = new OAuth(registry);
      for (var server : OAuthAuthorization.Server.values()) {
        if (!env.getProperty("molecule.oauth." + server.name(), Boolean.class, false)) continue;
        var settings = new java.util.HashMap<String, String>();
        String prefix = "OAUTH_" + server.name().toUpperCase(java.util.Locale.ROOT) + "_";
        for (var suffix :
            java.util.List.of(
                "CLIENT_ID",
                "CLIENT_SECRET",
                "TENANT_ID",
                "AUTHORIZE_URL",
                "TOKEN_URL",
                "USER_URL",
                "EMAILS_URL",
                "TEAM_ID",
                "KEY_ID",
                "PRIVATE_KEY")) {
          var key = prefix + suffix;
          String value = env.getProperty(key);
          if (value != null) settings.put(key, value);
        }
        settings.put("APP_ORIGIN", env.getProperty("APP_ORIGIN", ""));
        oauth.register(OAuthExchange.provider(server, settings, new Http(registry)));
      }
      beans.getBeanProvider(OAuth.ProviderConfig.class).orderedStream().forEach(oauth::register);
      beans
          .getBeanProvider(ProcessLifecycle.Provider.class)
          .ifAvailable(provider -> new ProcessLifecycle(registry).setProvider(provider));
      if ("overlap".equals(env.getProperty("molecule.text-provenance")))
        new TextProvenance(registry).setProvider(new OverlapAttribution());
      beans
          .getBeanProvider(TextProvenance.Attributor.class)
          .ifAvailable(provider -> new TextProvenance(registry).setProvider(provider));
      var push = new PushNotifications(registry);
      var delivery = new CaptureDelivery(registry);
      var selected = env.getProperty("molecule.channel", "");
      var channelClock = java.time.Clock.systemUTC();
      for (String name :
          java.util.List.of("capture", "discord", "slack", "telegram", "messenger", "whatsapp")) {
        if (!selected.equals(name)
            && !env.getProperty("molecule.channel." + name, Boolean.class, false)) continue;
        MessagingChannel.Provider channel =
            switch (name) {
              case "capture" -> delivery.channel(null);
              case "discord" ->
                  new DiscordChannel(
                      registry,
                      channelClock,
                      env.getProperty("CHANNEL_DISCORD_BOT_TOKEN"),
                      env.getProperty("CHANNEL_DISCORD_PUBLIC_KEY"));
              case "slack" ->
                  new SlackChannel(
                      registry,
                      channelClock,
                      env.getProperty("SLACK_BOT_TOKEN"),
                      env.getProperty("SLACK_SIGNING_SECRET"));
              case "telegram" ->
                  new TelegramChannel(
                      registry,
                      channelClock,
                      env.getProperty("CHANNEL_TELEGRAM_BOT_TOKEN"),
                      env.getProperty("CHANNEL_TELEGRAM_WEBHOOK_SECRET"));
              case "messenger" ->
                  new MessengerChannel(
                      registry,
                      channelClock,
                      env.getProperty("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN"),
                      env.getProperty("CHANNEL_MESSENGER_APP_SECRET"));
              case "whatsapp" ->
                  new WhatsAppChannel(
                      registry,
                      channelClock,
                      env.getProperty("CHANNEL_WHATSAPP_ACCESS_TOKEN"),
                      env.getProperty("CHANNEL_WHATSAPP_PHONE_NUMBER_ID"),
                      env.getProperty("CHANNEL_WHATSAPP_APP_SECRET"));
              default -> throw new IllegalStateException("Unknown messaging channel");
            };
        var channels = MessagingChannel.providers(registry);
        channels.setProvider(name, channel);
        if (selected.equals(name)) channels.setProvider(channel);
      }
      beans
          .getBeanProvider(MessagingChannel.Provider.class)
          .orderedStream()
          .forEach(
              provider -> {
                var channels = MessagingChannel.providers(registry);
                channels.setProvider(provider.name(), provider);
                if (selected.isEmpty() || selected.equals(provider.name()))
                  channels.setProvider(provider);
              });
      if ("capture".equals(env.getProperty("molecule.push-notifications")))
        push.setProvider(delivery.push(null, env.getProperty("VAPID_PUBLIC_KEY")));
      if ("capture".equals(env.getProperty("molecule.webhook")))
        registry.bond("webhook", delivery.webhook(null));
      beans.getBeanProvider(PushNotifications.Provider.class).ifAvailable(push::setProvider);
      beans
          .getBeanProvider(PushNotifications.NativeProvider.class)
          .orderedStream()
          .forEach(provider -> push.setNativeProvider(provider.platform(), provider));
      beans
          .getBeanProvider(ModelHosting.Provider.class)
          .ifAvailable(provider -> registry.bond("model-hosting", provider));
      beans
          .getBeanProvider(Realtime.Provider.class)
          .ifAvailable(provider -> new Realtime(registry).setProvider(provider));
      beans
          .getBeanProvider(Templating.Provider.class)
          .ifAvailable(provider -> registry.bond("templating", provider));
      beans
          .getBeanProvider(Scheduler.Provider.class)
          .ifAvailable(provider -> registry.bond("scheduler", provider));
      beans
          .getBeanProvider(Cron.Provider.class)
          .ifAvailable(provider -> registry.bond("cron", provider));
      beans
          .getBeanProvider(ImportExport.Provider.class)
          .ifAvailable(provider -> registry.bond("import-export", provider));
      beans
          .getBeanProvider(Geolocation.Provider.class)
          .ifAvailable(provider -> registry.bond("geolocation", provider));
      beans
          .getBeanProvider(Esign.Provider.class)
          .ifAvailable(provider -> registry.bond("esign", provider));
      beans
          .getBeanProvider(Webhook.Provider.class)
          .ifAvailable(provider -> registry.bond("webhook", provider));
      beans
          .getBeanProvider(VideoRooms.Provider.class)
          .ifAvailable(provider -> registry.bond("video-rooms", provider));
      beans
          .getBeanProvider(MultiTenancy.Provider.class)
          .ifAvailable(provider -> registry.bond("multi-tenancy", provider));
      beans
          .getBeanProvider(VideoMeetings.Provider.class)
          .ifAvailable(provider -> registry.bond("video-meetings", provider));
      beans
          .getBeanProvider(OAuthClient.Provider.class)
          .ifAvailable(provider -> registry.bond("oauth-client", provider));
      beans
          .getBeanProvider(Images.Provider.class)
          .ifAvailable(provider -> registry.bond("image", provider));
      beans
          .getBeanProvider(Shipping.Provider.class)
          .ifAvailable(provider -> registry.bond("shipping", provider));
      beans
          .getBeanProvider(Pdf.Provider.class)
          .ifAvailable(provider -> registry.bond("pdf", provider));
      beans
          .getBeanProvider(NotificationCenter.Provider.class)
          .ifAvailable(provider -> registry.bond("notification-center", provider));
      beans
          .getBeanProvider(EmailsInbound.Provider.class)
          .ifAvailable(provider -> registry.bond("emails-inbound", provider));
      beans
          .getBeanProvider(Calendars.Provider.class)
          .ifAvailable(provider -> registry.bond("calendar", provider));
      beans
          .getBeanProvider(Compliance.Provider.class)
          .ifAvailable(provider -> registry.bond("compliance", provider));
      beans
          .getBeanProvider(CryptoPrices.Provider.class)
          .ifAvailable(provider -> registry.bond("crypto-prices", provider));
      beans
          .getBeanProvider(DrugDatabase.Provider.class)
          .ifAvailable(provider -> registry.bond("drug-database", provider));
      beans
          .getBeanProvider(EquityPrices.Provider.class)
          .ifAvailable(provider -> registry.bond("equity-prices", provider));
      var amadeus =
          new AmadeusClient.Config(
              env.getProperty("AMADEUS_CLIENT_ID"),
              env.getProperty("AMADEUS_CLIENT_SECRET"),
              env.getProperty("AMADEUS_BASE_URL"),
              env.getProperty("AMADEUS_USE_PRODUCTION", Boolean.class, false),
              env.getProperty("molecule.amadeus.timeout", Integer.class),
              env.getProperty("molecule.amadeus.token-skew-seconds", Integer.class));
      if ("amadeus".equals(env.getProperty("molecule.flights")))
        registry.bond(
            "flights",
            new AmadeusFlights(
                registry,
                new AmadeusFlights.Config(
                    amadeus.clientId(),
                    amadeus.clientSecret(),
                    amadeus.baseUrl(),
                    amadeus.useProduction(),
                    amadeus.timeout(),
                    env.getProperty("molecule.amadeus.offer-cache-size", Integer.class)),
                java.time.Clock.systemUTC()));
      if ("amadeus".equals(env.getProperty("molecule.hotels")))
        registry.bond("hotels", new AmadeusHotels(registry, amadeus, java.time.Clock.systemUTC()));
      if ("amadeus".equals(env.getProperty("molecule.travel")))
        registry.bond("travel", new AmadeusTravel(registry, amadeus, java.time.Clock.systemUTC()));
      beans
          .getBeanProvider(Flights.Provider.class)
          .ifAvailable(provider -> registry.bond("flights", provider));
      beans
          .getBeanProvider(FxRates.Provider.class)
          .ifAvailable(provider -> registry.bond("fx-rates", provider));
      beans
          .getBeanProvider(Hotels.Provider.class)
          .ifAvailable(provider -> registry.bond("hotels", provider));
      beans
          .getBeanProvider(Kyc.Provider.class)
          .ifAvailable(provider -> registry.bond("kyc", provider));
      beans
          .getBeanProvider(MediaStreaming.Provider.class)
          .ifAvailable(provider -> registry.bond("media-streaming", provider));
      beans
          .getBeanProvider(NutritionDatabase.Provider.class)
          .ifAvailable(provider -> registry.bond("nutrition-database", provider));
      beans
          .getBeanProvider(Reporting.Provider.class)
          .ifAvailable(provider -> registry.bond("reporting", provider));
      beans
          .getBeanProvider(Sitemap.Provider.class)
          .ifAvailable(provider -> registry.bond("sitemap", provider));
      beans
          .getBeanProvider(Travel.Provider.class)
          .ifAvailable(provider -> registry.bond("travel", provider));
      beans
          .getBeanProvider(Weather.Provider.class)
          .ifAvailable(provider -> registry.bond("weather", provider));
      beans
          .getBeanProvider(WebContent.Provider.class)
          .ifAvailable(provider -> registry.bond("web-content", provider));
      beans
          .getBeanProvider(Workflows.Provider.class)
          .ifAvailable(provider -> registry.bond("workflow", provider));
    };
  }

  @FunctionalInterface
  public interface Registration {
    void register(BondRegistry registry);
  }

  @Bean
  public BondRegistry bondRegistry(
      ObjectProvider<Registration> registrations, org.springframework.core.env.Environment env) {
    var registry = new BondRegistry();
    registrations.orderedStream().forEach(registration -> registration.register(registry));
    if (env.getProperty("molecule.activity-capture", Boolean.class, false))
      ActivityCapture.setup(
          registry,
          env.getProperty("MOLECULE_ACTIVITY_URL"),
          env.getProperty("MOLECULE_ACTIVITY_MODE"),
          env.getProperty("MOLECULE_VAULT_TOKEN"),
          env.getProperty("MOLECULE_APP_ID"),
          env.getProperty("VAPID_PUBLIC_KEY"));
    registry.validateBonds();
    return registry;
  }
}
