package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.*;
import org.springframework.beans.factory.support.*;
import org.springframework.context.EnvironmentAware;
import org.springframework.context.annotation.ImportBeanDefinitionRegistrar;
import org.springframework.core.env.Environment;
import org.springframework.core.type.AnnotationMetadata;

/** Opt-in Spring beans named by npm package for cross-language configuration. */
public final class ModuleRegistrar implements ImportBeanDefinitionRegistrar, EnvironmentAware {
  public interface Slugifier {
    String slugify(String value);
  }

  public interface Scorer {
    double pureScore(RankScore.Item item);
  }

  public interface Schedule {
    Optional<String> nextOccurrence(RecurringSchedule.Rule rule);
  }

  public interface Review {
    SpacedRepetition.State reviewSm2(SpacedRepetition.State state, int grade);
  }

  public interface Fingerprint {
    String fingerprintError(StackFingerprint.Input input, StackFingerprint.Options options);
  }

  public interface EmailValidator {
    boolean isEmail(String value);
  }

  public interface BreachChecker {
    BreachCheck.Split sha1Split(String password);
  }

  public interface ActivityCaptureWiring {
    void setup(
        BondRegistry registry,
        String url,
        String mode,
        String token,
        String appId,
        String vapidKey);
  }

  public interface TierDefiner {
    Billing.Tiers defineTiers(List<Billing.Tier> tiers);
  }

  private Environment env;

  public void setEnvironment(Environment environment) {
    env = environment;
  }

  static List<String> catalog() {
    try (var input = ModuleRegistrar.class.getResourceAsStream("modules.json")) {
      return List.of(new ObjectMapper().readValue(Objects.requireNonNull(input), String[].class));
    } catch (IOException failure) {
      throw new UncheckedIOException(failure);
    }
  }

  private static BeanDefinitionBuilder bound(Class<?> service, Object... arguments) {
    var builder =
        BeanDefinitionBuilder.genericBeanDefinition(service)
            .addConstructorArgReference("bondRegistry");
    for (var arg : arguments) builder.addConstructorArgValue(arg);
    return builder;
  }

  private static BeanDefinitionBuilder locale(String key) {
    return BeanDefinitionBuilder.genericBeanDefinition(
        LocaleCatalog.class,
        () -> {
          try {
            return LocaleCatalog.load(key);
          } catch (IOException error) {
            throw new UncheckedIOException(error);
          }
        });
  }

  private static BeanDefinitionBuilder category(String key) {
    var name = key.toUpperCase(Locale.ROOT).replace('-', '_');
    for (var kind : NamedProviders.Category.values())
      if (kind.name().equals(name)) return bound(NamedProviders.class, kind, Object.class);
    return bound(Provider.class, Provider.Category.valueOf(name), Object.class);
  }

  private BeanDefinitionBuilder definition(String key) {
    if (key.startsWith("locales-")) return locale(key.substring("locales-".length()));
    return switch (key) {
      case "templating" -> bound(Templating.class);
      case "scheduler" -> bound(Scheduler.class);
      case "cron" -> bound(Cron.class);
      case "import-export" -> bound(ImportExport.class);
      case "web-search" -> bound(WebSearch.class);
      case "geolocation" -> bound(Geolocation.class);
      case "esign" -> bound(Esign.class);
      case "webhook" -> bound(Webhook.class);
      case "video-rooms" -> bound(VideoRooms.class);
      case "multi-tenancy" -> bound(MultiTenancy.class);
      case "video-meetings" -> bound(VideoMeetings.class);
      case "oauth-client" -> bound(OAuthClient.class);
      case "image" -> bound(Images.class);
      case "shipping" -> bound(Shipping.class);
      case "pdf" -> bound(Pdf.class);
      case "notification-center" -> bound(NotificationCenter.class);
      case "emails-inbound" -> bound(EmailsInbound.class);
      case "middleware-validation" ->
          BeanDefinitionBuilder.genericBeanDefinition(ValidationMiddleware.class);
      case "search" -> bound(SearchService.class);
      case "content" -> bound(Content.class);
      case "deploy-rollout" -> bound(DeployRollout.class);
      case "model-hosting" -> bound(ModelHosting.class);
      case "realtime" -> bound(Realtime.class);
      case "push-notifications" -> bound(PushNotifications.class);
      case "process-lifecycle" -> bound(ProcessLifecycle.class);
      case "database" -> bound(Database.class);
      case "oauth" -> bound(OAuth.class);
      case "uploads" -> bound(Uploads.class);
      case "i18n" -> bound(I18n.class);
      case "entitlements" -> bound(Entitlements.class);
      case "uptime" -> bound(Uptime.class);
      case "monitoring" -> bound(Monitoring.class);
      case "upstream-balancer" -> bound(UpstreamBalancer.class);
      case "middleware-cors" -> bound(Cors.class);
      case "middleware-cookie-parser" -> bound(CookieParser.class);
      case "middleware-body-parser" -> bound(BodyParser.class);
      case "middleware-analytics" -> bound(Middleware.Tracking.class);
      case "middleware-request-logging" -> bound(Middleware.RequestLogging.class);
      case "calendar" -> bound(Calendars.class);
      case "compliance" -> bound(Compliance.class);
      case "crypto-prices" -> bound(CryptoPrices.class);
      case "drug-database" -> bound(DrugDatabase.class);
      case "equity-prices" -> bound(EquityPrices.class);
      case "flights" -> bound(Flights.class);
      case "leaderboard" -> bound(Leaderboard.class);
      case "fx-rates" -> bound(FxRates.class);
      case "hotels" -> bound(Hotels.class);
      case "kyc" -> bound(Kyc.class);
      case "media-streaming" -> bound(MediaStreaming.class);
      case "nutrition-database" -> bound(NutritionDatabase.class);
      case "reporting" -> bound(Reporting.class);
      case "sitemap" -> bound(Sitemap.class);
      case "travel" -> bound(Travel.class);
      case "weather" -> bound(Weather.class);
      case "web-content" -> bound(WebContent.class);
      case "workflow" -> bound(Workflows.class);
      case "secrets" -> {
        var modules = new ArrayList<String>();
        for (String kind :
            List.of(
                "ai",
                "emails",
                "analytics",
                "secrets",
                "sms",
                "encryption",
                "search",
                "queue",
                "cache",
                "activity",
                "database",
                "password",
                "rate-limit",
                "logger",
                "feature-flags")) {
          String choice = env.getProperty("molecule." + kind);
          if (choice != null) modules.add("@molecule/api-" + kind + "-" + choice);
        }
        for (String channel : List.of("slack", "webhook"))
          if (env.getProperty("molecule.notifications." + channel, Boolean.class, false))
            modules.add("@molecule/api-notifications-" + channel);
        yield bound(Secrets.class, (Object) modules.toArray(String[]::new));
      }
      case "activity" -> bound(Activity.class);
      case "ai-image-generation-pipeline" -> bound(ImagePipeline.class);
      case "ai-rag-qa" -> bound(RagQa.class);
      case "ai-email-composer" -> bound(EmailComposer.class);
      case "ai-document-extraction" -> bound(DocumentExtraction.class);
      case "ai-moderation-pipeline" -> bound(ModerationPipeline.class);
      case "ai-quiz-generation" -> bound(QuizGeneration.class);
      case "notifications" -> bound(Notifications.class);
      case "encryption" -> bound(Encryption.class);
      case "audit" -> bound(Audit.class);
      case "error-tracking" -> bound(ErrorTracking.class);
      case "permissions" -> bound(Permissions.class);
      case "agent-transcript" -> bound(AgentTranscript.class);
      case "analytics" -> bound(Analytics.class);
      case "cache" -> bound(CacheService.class);
      case "config" -> bound(Config.class);
      case "content-moderation" -> bound(ContentModeration.class, Object.class, Object.class);
      case "deploy-target" -> bound(DeployTargets.class, Object.class);
      case "document-text" -> bound(DocumentText.class);
      case "email-templates" -> bound(EmailTemplates.class);
      case "emails" -> bound(Emails.class);
      case "external-auth" -> bound(ExternalAuth.class);
      case "feature-flags" -> bound(FeatureFlags.class);
      case "git-provider" -> BeanDefinitionBuilder.genericBeanDefinition(GitProviders.class);
      case "instance-leadership" -> bound(InstanceLeadership.class);
      case "logger" -> bound(Logging.class);
      case "password" -> bound(Passwords.class, env.getProperty("SALT_ROUNDS", "12"));
      case "payments" -> BeanDefinitionBuilder.genericBeanDefinition(Payments.class, Payments::new);
      case "project-archive" ->
          bound(ProjectArchive.class, Object.class, ProjectArchive.ExternalState.class);
      case "queue" -> bound(QueueService.class);
      case "rate-limit" -> bound(RateLimit.class);
      case "screenshots" -> bound(Screenshots.class);
      case "sms" -> bound(Sms.class);
      case "staging" -> bound(Staging.class, Object.class);
      case "text-provenance" -> bound(TextProvenance.class);
      case "two-factor" -> bound(TwoFactor.class);
      case "wearable" -> bound(Wearables.class, Object.class);
      case "rank-score" ->
          BeanDefinitionBuilder.genericBeanDefinition(Scorer.class, () -> RankScore::pureScore);
      case "recurring-schedule" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Schedule.class, () -> RecurringSchedule::nextOccurrence);
      case "feed-podcast" ->
          BeanDefinitionBuilder.genericBeanDefinition(PodcastFeed.class, PodcastFeed::new);
      case "feed-rss" ->
          BeanDefinitionBuilder.genericBeanDefinition(Syndication.class, Syndication::new);
      case "payroll-tax-us" ->
          BeanDefinitionBuilder.genericBeanDefinition(PayrollTax.class, PayrollTax::new);
      case "quiz-grading" ->
          BeanDefinitionBuilder.genericBeanDefinition(QuizGrading.class, QuizGrading::new);
      case "semantic-search" -> bound(SemanticSearch.class);
      case "staging-state" ->
          BeanDefinitionBuilder.genericBeanDefinition(StagingState.class, StagingState::new);
      case "realtime-rooms" -> bound(RoomMembership.class);
      case "slug" ->
          BeanDefinitionBuilder.genericBeanDefinition(Slugifier.class, () -> Slugs::slugify);
      case "spaced-repetition" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Review.class, () -> SpacedRepetition::reviewSm2);
      case "stack-fingerprint" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Fingerprint.class, () -> StackFingerprint::fingerprintError);
      case "utilities-validation" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              EmailValidator.class, () -> Validation::isEmail);
      case "breach-check" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              BreachChecker.class, () -> BreachCheck::sha1Split);
      case "qr-code" -> BeanDefinitionBuilder.genericBeanDefinition(QrCode.class, QrCode::new);
      case "activity-capture" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              ActivityCaptureWiring.class, () -> ActivityCapture::setup);
      case "smtp" -> BeanDefinitionBuilder.genericBeanDefinition(Smtp.class, Smtp::new);
      case "feed-rss-parser" ->
          BeanDefinitionBuilder.genericBeanDefinition(FeedReader.class, FeedReader::new);
      case "link-preview" ->
          BeanDefinitionBuilder.genericBeanDefinition(LinkPreview.class, LinkPreview::new);
      case "oembed" -> BeanDefinitionBuilder.genericBeanDefinition(OEmbed.class, OEmbed::new);
      case "ai" -> bound(Ai.class);
      case "ai-tools" -> BeanDefinitionBuilder.genericBeanDefinition(AiTools.class, AiTools::new);
      case "jwt" -> bound(Jwt.class);
      case "ai-workflow-engine" -> bound(WorkflowEngine.class);
      case "billing-routes" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              TierDefiner.class, () -> Billing::defineTiers);
      case "http" -> bound(Http.class);
      case "formula-engine" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              FormulaAndDataUtilities.FormulaEngine.Sheet.class,
              FormulaAndDataUtilities.FormulaEngine.Sheet::new);
      case "openapi" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class,
              () -> FormulaAndDataUtilities.OpenApi.defineOpenApi("Molecule API", "1.0.0"));
      case "proxy-agent" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> FormulaAndDataUtilities.ProxyAgent.class);
      case "database-remote" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> FormulaAndDataUtilities.RemoteDatabase.class);
      case "git-workspace" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> FormulaAndDataUtilities.GitWorkspace.class);
      case "imap" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> FormulaAndDataUtilities.ImapClient.class);
      case "export-pptx" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> DocumentAndPassUtilities.ExportPptx.class);
      case "wallet-pass" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> DocumentAndPassUtilities.WalletPass.class);
      case "canvas-render" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> DocumentAndPassUtilities.CanvasRender.class);
      case "image-compositor" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> MediaRenderUtilities.ImageCompositor.class);
      case "animation-renderer" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> MediaRenderUtilities.AnimationRenderer.class);
      case "audio-render" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              MediaRenderUtilities.AudioRender.JobStore.class,
              MediaRenderUtilities.AudioRender.JobStore::new);
      case "video-render" ->
          BeanDefinitionBuilder.genericBeanDefinition(
              Object.class, () -> MediaRenderUtilities.VideoRender.class);
      default -> category(key);
    };
  }

  @Override
  public void registerBeanDefinitions(
      AnnotationMetadata metadata, BeanDefinitionRegistry registry) {
    var selected = env.getProperty("molecule.modules", "");
    if (selected.isBlank()) return;
    var supported = Set.copyOf(catalog());
    for (String name : selected.split(",")) {
      if (!supported.contains(name))
        throw new IllegalArgumentException("Unknown Java API module: " + name);
      registry.registerBeanDefinition(
          name, definition(name.substring("@molecule/api-".length())).getBeanDefinition());
    }
  }
}
