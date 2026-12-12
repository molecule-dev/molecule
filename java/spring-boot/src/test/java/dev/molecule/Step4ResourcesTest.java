package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

class Step4ResourcesTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  @TempDir Path tempDir;

  private JsonNode runRef() throws Exception {
    var pb =
        new ProcessBuilder("node", "../reference/step4-resources.mjs").redirectErrorStream(false);
    pb.environment().put("JWT_KEYS_DIR", tempDir.resolve("jwt-keys").toString());
    var proc = pb.start();
    String out = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
    String err = new String(proc.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
    assertEquals(0, proc.waitFor(), "step4-resources.mjs failed: " + err);
    String[] lines = out.strip().split("\n");
    return JSON.readTree(lines[lines.length - 1]);
  }

  private JdbcDatabase sqlite(String name) {
    return new JdbcDatabase(new DriverManagerDataSource("jdbc:sqlite:" + tempDir.resolve(name)));
  }

  private static List<String> strList(JsonNode arr) {
    var out = new ArrayList<String>();
    arr.forEach(n -> out.add(n.asText()));
    return out;
  }

  @Test
  void publishedCatalogAndCommerceResources() throws Exception {
    var ref = runRef().required("catalogCommerce");
    var db = sqlite("commerce.db");

    // ai-models
    assertEquals(
        ref.path("aiModelsCount").asInt(), CatalogAndCommerceResources.AiModels.models().size());
    assertFalse(CatalogAndCommerceResources.AiModels.getAvailableModels().isEmpty());

    // cart
    CatalogAndCommerceResources.Cart.ensureSchema(db);
    CatalogAndCommerceResources.Cart.addItem(db, "c1", "p1", "Widget", 10.10, 3);
    var items = CatalogAndCommerceResources.Cart.getCart(db, "c1");
    assertEquals(
        0,
        BigDecimal.valueOf(ref.path("cartSubtotal").asDouble())
            .compareTo(CatalogAndCommerceResources.Cart.computeSubtotal(items)));
    var summary =
        CatalogAndCommerceResources.Cart.summarize(
            items, "percentage", BigDecimal.TEN, new BigDecimal("0.10"));
    assertEquals(new BigDecimal("30.00"), summary.total());

    // order
    assertEquals(
        strList(ref.path("orderStatuses")), CatalogAndCommerceResources.Orders.ORDER_STATUSES);
    assertEquals(
        strList(ref.path("orderMerchant")), CatalogAndCommerceResources.Orders.MERCHANT_STATES);
    CatalogAndCommerceResources.Orders.ensureSchema(db);
    var ord = CatalogAndCommerceResources.Orders.create(db, "u1", 99.5);
    var confirmed =
        CatalogAndCommerceResources.Orders.transition(
            db, String.valueOf(ord.get("id")), "confirmed", true);
    assertEquals("confirmed", confirmed.get("status"));
    assertThrows(
        IllegalStateException.class,
        () ->
            CatalogAndCommerceResources.Orders.transition(
                db, String.valueOf(ord.get("id")), "cancelled", false));

    // product & inventory
    assertTrue(ref.path("hasProduct").asBoolean());
    assertTrue(ref.path("hasInventory").asBoolean());
    CatalogAndCommerceResources.Products.ensureSchema(db);
    var prod = CatalogAndCommerceResources.Products.create(db, "Shoes", "shoes", 120.0);
    CatalogAndCommerceResources.Products.createVariant(
        db, String.valueOf(prod.get("id")), "SHOE-10", 120.0);
    CatalogAndCommerceResources.Inventory.ensureSchema(db);
    CatalogAndCommerceResources.Inventory.setStock(db, "SHOE-10", 5, 3);
    var reserved = CatalogAndCommerceResources.Inventory.reserve(db, "SHOE-10", 3);
    assertEquals(2, ((Number) reserved.get("available")).intValue());
    assertEquals(1, CatalogAndCommerceResources.Inventory.lowStockAlerts(db).size());

    // invoice
    assertEquals(
        strList(ref.path("invoiceStatuses")),
        CatalogAndCommerceResources.Invoices.INVOICE_STATUSES);
    var totals =
        CatalogAndCommerceResources.Invoices.computeTotals(
            List.of(
                new CatalogAndCommerceResources.Invoices.LineItem(
                    "Dev", BigDecimal.valueOf(2), BigDecimal.valueOf(50))),
            BigDecimal.TEN,
            BigDecimal.valueOf(25));
    assertEquals(new BigDecimal("110.00"), totals.total());
    assertEquals(new BigDecimal("85.00"), totals.balanceDue());
    CatalogAndCommerceResources.Invoices.ensureSchema(db);
    db.create(
        "invoices",
        Map.of(
            "id",
            "inv-1",
            "userId",
            "u1",
            "status",
            "sent",
            "total",
            110.0,
            "amountPaid",
            0.0,
            "createdAt",
            "2026-01-01T00:00:00Z"));
    assertEquals(
        "partial",
        CatalogAndCommerceResources.Invoices.recordPayment(db, "inv-1", 50.0).get("status"));
    assertEquals(
        "paid",
        CatalogAndCommerceResources.Invoices.recordPayment(db, "inv-1", 60.0).get("status"));

    // payment & payment-method
    assertEquals(
        ref.path("paymentTable").asText(),
        CatalogAndCommerceResources.PaymentRecords.PAYMENTS_TABLE);
    assertEquals(
        ref.path("paymentMethodTable").asText(),
        CatalogAndCommerceResources.PaymentRecords.PAYMENT_METHODS_TABLE);
    CatalogAndCommerceResources.PaymentRecords.ensureSchema(db);
    var pm =
        CatalogAndCommerceResources.PaymentRecords.attachPaymentMethod(
            db, "u1", "visa", "4242", true);
    assertEquals("4242", pm.get("last4"));

    // booking
    assertEquals(
        strList(ref.path("bookingStatuses")),
        CatalogAndCommerceResources.Bookings.BOOKING_STATUSES);
    assertEquals(
        ref.path("bookingEndTime").asText(),
        CatalogAndCommerceResources.Bookings.computeEndTime("2026-01-01T10:00:00.000Z", 45));
    CatalogAndCommerceResources.Bookings.ensureSchema(db);
    CatalogAndCommerceResources.Bookings.book(db, "room-1", "u1", "2026-01-01T10:00:00Z", 60);
    assertThrows(
        IllegalStateException.class,
        () ->
            CatalogAndCommerceResources.Bookings.book(
                db, "room-1", "u2", "2026-01-01T10:30:00Z", 30));

    // property & room-type
    assertTrue(ref.path("hasProperty").asBoolean());
    assertTrue(ref.path("hasRoomType").asBoolean());
    CatalogAndCommerceResources.Hospitality.ensureSchema(db);
    var prop =
        CatalogAndCommerceResources.Hospitality.createProperty(db, "Alpine Lodge", "123 Peak Rd");
    var rt =
        CatalogAndCommerceResources.Hospitality.createRoomType(
            db, String.valueOf(prop.get("id")), "Suite", 4, 240.0);
    assertEquals("Suite", rt.get("name"));
  }

  @Test
  void publishedAuthDeviceOpsResources() throws Exception {
    var ref = runRef().required("authDeviceOps");
    var db = sqlite("ops.db");

    // api-key & device-auth-token
    assertEquals(
        ref.path("apiKeyPrefix").asText(), AuthDeviceOpsResources.TokenResources.API_KEY_PREFIX);
    assertEquals(
        ref.path("apiKeyHash").asText(),
        AuthDeviceOpsResources.TokenResources.hashPlaintextToken("test-token"));
    assertEquals(
        ref.path("apiKeyMask").asText(),
        AuthDeviceOpsResources.TokenResources.maskPlaintextToken("sk_abcdefghijklmnop"));
    assertEquals(
        ref.path("devTokPrefix").asText(),
        AuthDeviceOpsResources.TokenResources.DEVICE_TOKEN_PREFIX);
    AuthDeviceOpsResources.TokenResources.ensureSchema(db);
    var key = AuthDeviceOpsResources.TokenResources.createApiKey(db, "u1", "CI Key");
    assertTrue(String.valueOf(key.get("plaintext")).startsWith("sk_"));
    var dtok = AuthDeviceOpsResources.TokenResources.issueDeviceToken(db, "dev-1");
    assertTrue(String.valueOf(dtok.get("plaintext")).startsWith("dvt_"));

    // device
    assertEquals(ref.path("deviceTable").asText(), "devices");
    AuthDeviceOpsResources.Devices.ensureSchema(db);
    String d1 = AuthDeviceOpsResources.Devices.createOrUpdate(db, "u1", "MacBook");
    assertEquals(d1, AuthDeviceOpsResources.Devices.createOrUpdate(db, "u1", "MacBook"));

    // feature-flag
    assertEquals(
        strList(ref.path("flagStates")), AuthDeviceOpsResources.FeatureFlagResource.FLAG_STATES);
    assertEquals(
        strList(ref.path("flagTypes")), AuthDeviceOpsResources.FeatureFlagResource.FLAG_TYPES);
    AuthDeviceOpsResources.FeatureFlagResource.ensureSchema(db);
    var ff =
        AuthDeviceOpsResources.FeatureFlagResource.createFlag(
            db, "u1", "dark-mode", "on", "boolean");
    assertEquals("dark-mode", ff.get("key"));

    // firmware & readings
    assertTrue(ref.path("hasFirmware").asBoolean());
    assertEquals(
        strList(ref.path("granularities")), AuthDeviceOpsResources.IotResources.GRANULARITIES);
    AuthDeviceOpsResources.IotResources.ensureSchema(db);
    var fw = AuthDeviceOpsResources.IotResources.createFirmware(db, "u1", "1.2.0", "released");
    assertEquals("1.2.0", fw.get("version"));
    AuthDeviceOpsResources.IotResources.ingestReading(db, "dev-1", "temp", 21.5, null);
    var agg =
        AuthDeviceOpsResources.IotResources.summarizeValues(
            "2026-01-01T00", List.of(20.0, 22.0, 24.0));
    assertEquals(22.0, agg.avg(), 1e-6);

    // status-page & subscriber
    assertEquals(ref.path("statusPageTable").asText(), "services");
    assertEquals(
        strList(ref.path("subscriberChannels")),
        AuthDeviceOpsResources.StatusAndSubscribers.SUBSCRIBER_CHANNELS);
    assertEquals(
        strList(ref.path("subscriberStatuses")),
        AuthDeviceOpsResources.StatusAndSubscribers.SUBSCRIBER_STATUSES);
    AuthDeviceOpsResources.StatusAndSubscribers.ensureSchema(db);
    var sub = AuthDeviceOpsResources.StatusAndSubscribers.subscribe(db, "email", "ops@example.com");
    assertTrue(
        AuthDeviceOpsResources.StatusAndSubscribers.confirmSubscriber(
            db, String.valueOf(sub.get("token"))));

    // project & workspace
    assertEquals(
        strList(ref.path("projectTypes")),
        AuthDeviceOpsResources.ProjectsAndWorkspaces.PROJECT_TYPES);
    assertEquals(
        strList(ref.path("workspaceRoles")),
        AuthDeviceOpsResources.ProjectsAndWorkspaces.WORKSPACE_ROLES);
    AuthDeviceOpsResources.ProjectsAndWorkspaces.ensureSchema(db);
    var proj =
        AuthDeviceOpsResources.ProjectsAndWorkspaces.createProject(
            db, "u1", "Portal", "full-stack");
    assertEquals("Portal", proj.get("name"));
    var ws = AuthDeviceOpsResources.ProjectsAndWorkspaces.createWorkspace(db, "u1", "Acme", "acme");
    assertEquals("acme", ws.get("slug"));
    assertThrows(
        SecurityException.class,
        () -> AuthDeviceOpsResources.ProjectsAndWorkspaces.assertCanGrantRole("member", "admin"));
  }

  @Test
  void publishedContentCollabResources() throws Exception {
    var ref = runRef().required("contentCollab");
    var db = sqlite("collab.db");

    // article
    assertEquals(
        ref.path("articleType").asText(), ContentCollabResources.Articles.ARTICLE_RESOURCE_TYPE);
    assertEquals(
        ref.path("articleFav").asText(), ContentCollabResources.Articles.FAVORITE_REACTION);
    assertEquals(
        ref.path("articleMaxPage").asInt(), ContentCollabResources.Articles.MAX_ARTICLES_PAGE);
    ContentCollabResources.Articles.ensureSchema(db);
    var art =
        ContentCollabResources.Articles.createArticle(
            db, "u1", "hello-world", "Hello", "Body", "published");
    assertEquals("hello-world", art.get("slug"));
    assertThrows(
        IllegalArgumentException.class,
        () ->
            ContentCollabResources.Articles.createArticle(
                db, "u1", "feed", "Bad", "Body", "draft"));

    // wiki-page
    assertEquals(
        ref.path("wikiSlugOk").asBoolean(),
        ContentCollabResources.WikiPages.SLUG_REGEX.matcher("getting-started-2").matches());
    ContentCollabResources.WikiPages.ensureSchema(db);
    var root =
        ContentCollabResources.WikiPages.createPage(db, "sp1", null, "root", "Root", "# Root");
    var child =
        ContentCollabResources.WikiPages.createPage(
            db, "sp1", String.valueOf(root.get("id")), "child", "Child", "# Child");
    assertEquals(
        2,
        ContentCollabResources.WikiPages.getBreadcrumbs(db, String.valueOf(child.get("id")))
            .size());
    assertThrows(
        ContentCollabResources.WikiPages.WikiSlugConflictError.class,
        () -> ContentCollabResources.WikiPages.createPage(db, "sp1", null, "root", "Dup", "x"));

    // forum-thread, thread, message, ai-conversation
    assertEquals(
        strList(ref.path("forumStatuses")), ContentCollabResources.Discussions.THREAD_STATUSES);
    assertEquals(
        ref.path("messageEvents").path("messageSent").asText(),
        ContentCollabResources.Discussions.MESSAGE_REALTIME_EVENTS.get("messageSent"));
    assertTrue(ref.path("hasThread").asBoolean());
    assertTrue(ref.path("hasAiConv").asBoolean());
    assertEquals(
        List.of("u1", "u2"),
        ContentCollabResources.Discussions.canonicaliseParticipants(List.of("u2", "u1", "u2")));
    ContentCollabResources.Discussions.ensureSchema(db);
    var ft = ContentCollabResources.Discussions.createForumThread(db, "u1", "Question", "Help");
    ContentCollabResources.Discussions.addThreadMessage(
        db, String.valueOf(ft.get("id")), "u2", "Reply");

    // tag & template
    assertTrue(ref.path("hasTag").asBoolean());
    assertTrue(ref.path("hasTemplate").asBoolean());
    ContentCollabResources.TagsAndTemplates.ensureSchema(db);
    assertEquals(
        "Hello Ada!",
        ContentCollabResources.TagsAndTemplates.instantiateTemplate(
            "Hello {{name}}!", Map.of("name", "Ada")));

    // version-history
    var diff =
        ContentCollabResources.VersionHistory.diffSnapshots(
            Map.of("a", 1, "b", 2, "c", 3), Map.of("a", 1, "b", 9, "d", 4));
    assertEquals(ref.path("diff"), JSON.valueToTree(diff));
    ContentCollabResources.VersionHistory.ensureSchema(db);
    var v1 =
        ContentCollabResources.VersionHistory.createVersion(
            db, "article", "a1", "{\"title\":\"v1\"}", "u1");
    var v2 =
        ContentCollabResources.VersionHistory.createVersion(
            db, "article", "a1", "{\"title\":\"v2\"}", "u1");
    assertEquals(1, v1.get("version"));
    assertEquals(2, v2.get("version"));

    // trash
    assertTrue(ref.path("hasTrash").asBoolean());
    ContentCollabResources.Trash.ensureSchema(db);
    var restoredIds = new ArrayList<String>();
    ContentCollabResources.Trash.registerRestoreCallback(
        "article", m -> restoredIds.add(String.valueOf(m.get("resourceId"))));
    var trashed = ContentCollabResources.Trash.moveToTrash(db, "article", "a1", "u1", "{}");
    assertTrue(ContentCollabResources.Trash.restore(db, String.valueOf(trashed.get("id"))));
    assertEquals(List.of("a1"), restoredIds);
    ContentCollabResources.Trash.clearRestoreCallbacks();
  }

  @Test
  void publishedSocialHealthEduResources() throws Exception {
    var ref = runRef().required("socialHealthEdu");
    var db = sqlite("social.db");

    // activity-feed & notification
    assertTrue(ref.path("hasActivityFeed").asBoolean());
    assertTrue(ref.path("hasNotification").asBoolean());
    SocialHealthEduResources.FeedsAndNotifications.ensureSchema(db);
    SocialHealthEduResources.FeedsAndNotifications.logActivity(db, "u1", "u2", "liked", "post-1");
    assertEquals(1L, SocialHealthEduResources.FeedsAndNotifications.unseenCount(db, "u1"));

    // review
    assertTrue(ref.path("hasReview").asBoolean());
    SocialHealthEduResources.Reviews.ensureSchema(db);
    SocialHealthEduResources.Reviews.createReview(db, "product", "p1", "u1", 5, "Great");
    assertEquals(4.0, SocialHealthEduResources.Reviews.averageRating(List.of(5, 4, 3)), 1e-6);

    // share
    assertEquals(strList(ref.path("shareRoles")), SocialHealthEduResources.Shares.SHARE_ROLES);
    assertEquals(
        ref.path("shareCmp").asInt(),
        SocialHealthEduResources.Shares.compareRoles("editor", "viewer"));
    assertTrue(SocialHealthEduResources.Shares.canAccess("editor", "viewer"));
    assertFalse(SocialHealthEduResources.Shares.canAccess("viewer", "editor"));
    assertTrue(SocialHealthEduResources.Shares.generateSlug().length() >= 12);

    // course & grade
    assertEquals(
        ref.path("coursesTable").asText(), SocialHealthEduResources.Education.COURSES_TABLE);
    assertEquals(
        ref.path("gradeRungCount").asInt(),
        SocialHealthEduResources.Education.DEFAULT_GRADE_SCALE.size());
    assertEquals(
        ref.path("gradeFirstLetter").asText(),
        SocialHealthEduResources.Education.gradeForPercent(95).letter());
    assertEquals(
        86.67,
        SocialHealthEduResources.Education.weightedPercent(
            List.of(
                new SocialHealthEduResources.Education.Assessment(90, 100, 2),
                new SocialHealthEduResources.Education.Assessment(80, 100, 1))),
        1e-2);

    // event-type, meeting, medication
    assertEquals(
        strList(ref.path("eventLocationKinds")),
        SocialHealthEduResources.SchedulingAndHealth.LOCATION_KINDS);
    assertEquals(
        strList(ref.path("meetingStatuses")),
        SocialHealthEduResources.SchedulingAndHealth.MEETING_STATUSES);
    assertEquals(
        strList(ref.path("medLogStatuses")),
        SocialHealthEduResources.SchedulingAndHealth.LOG_STATUSES);
    assertEquals(
        strList(ref.path("medFrequencies")),
        SocialHealthEduResources.SchedulingAndHealth.MEDICATION_FREQUENCIES);
    assertEquals(
        50.0,
        SocialHealthEduResources.SchedulingAndHealth.adherenceRate(
            List.of("taken", "missed", "late", "skipped")),
        1e-2);
    SocialHealthEduResources.SchedulingAndHealth.ensureSchema(db);
  }
}
