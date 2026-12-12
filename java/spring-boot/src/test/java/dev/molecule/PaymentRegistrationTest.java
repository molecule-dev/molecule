package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.*;

class PaymentRegistrationTest {
  @Test
  void captureBilling() throws Exception {
    try (var context = new AnnotationConfigApplicationContext()) {
      context
          .getEnvironment()
          .getPropertySources()
          .addFirst(
              new MapPropertySource(
                  "test",
                  Map.of(
                      "molecule.payments",
                      "capture",
                      "APP_ORIGIN",
                      "https://app.example.test",
                      "NODE_ENV",
                      "test")));
      context.register(BondConfiguration.class, ProviderConfiguration.class);
      context.refresh();
      var capture = context.getBean(PaymentCapture.class);
      var payments =
          context
              .getBean(BondRegistry.class)
              .get("payments", "stripe", Billing.Provider.class)
              .orElseThrow();
      assertNull(payments.portal().createPortalSession("test", null));
      var update = payments.checkout().updateSubscription("test", "pro");
      assertTrue(
          update
              .checkoutUrl()
              .startsWith("https://app.example.test/plan-updated?provider=stripe&sessionId="));
      var session = capture.getCaptured().checkoutSessions().getFirst().id();
      assertTrue(capture.verifySubscription(session).autoRenews());
      assertTrue(payments.cancel().cancelSubscription("test"));
      assertFalse(capture.verifySubscription(session).autoRenews());
      assertEquals("https://app.example.test", payments.portal().createPortalSession("test", null));
    }
    var env = new StandardEnvironment();
    env.setActiveProfiles("production");
    assertThrows(
        IllegalStateException.class, () -> new ProviderConfiguration().capturedBilling(env));
  }

  @Test
  void receiptProviders() {
    for (var choice :
        Map.of(
                "apple",
                ApplePurchases.class,
                "google",
                GooglePlay.class,
                "revenuecat",
                RevenueCat.class)
            .entrySet()) {
      try (var context = new AnnotationConfigApplicationContext()) {
        context
            .getEnvironment()
            .getPropertySources()
            .addFirst(new MapPropertySource("test", Map.of("molecule.payments", choice.getKey())));
        context.register(BondConfiguration.class, ProviderConfiguration.class);
        context.refresh();
        var payments =
            context
                .getBean(BondRegistry.class)
                .require("payments", choice.getKey(), Billing.Provider.class);
        assertInstanceOf(choice.getValue(), payments.receipts());
        assertNull(payments.checkout());
      }
    }
  }

  @Test
  void paypalRegistration() {
    try (var context = new AnnotationConfigApplicationContext()) {
      context
          .getEnvironment()
          .getPropertySources()
          .addFirst(new MapPropertySource("test", Map.of("molecule.payments", "paypal")));
      context.register(BondConfiguration.class, ProviderConfiguration.class);
      context.refresh();
      var payments =
          context.getBean(BondRegistry.class).require("payments", "paypal", Billing.Provider.class);
      assertInstanceOf(PayPal.class, payments.receipts());
      assertSame(payments.receipts(), payments.cancel());
      assertSame(payments.checkout(), payments.receipts());
    }
  }

  @Test
  void stripeRegistration() {
    try (var context = new AnnotationConfigApplicationContext()) {
      context
          .getEnvironment()
          .getPropertySources()
          .addFirst(new MapPropertySource("test", Map.of("molecule.payments", "stripe")));
      context.register(BondConfiguration.class, ProviderConfiguration.class);
      context.refresh();
      var payments =
          context.getBean(BondRegistry.class).require("payments", "stripe", Billing.Provider.class);
      assertInstanceOf(StripePayments.class, payments.receipts());
      assertSame(payments.receipts(), payments.cancel());
      assertSame(payments.checkout(), payments.receipts());
      assertSame(payments.portal(), payments.receipts());
    }
  }
}
