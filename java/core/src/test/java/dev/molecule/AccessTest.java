package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class AccessTest {
  @Test
  void publishedDelegation() throws Exception {
    var mapper =
        new ObjectMapper()
            .enable(DeserializationFeature.USE_LONG_FOR_INTS)
            .setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var process =
        new ProcessBuilder("node", "../reference/access.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var ref = mapper.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    var registry = new BondRegistry();
    var auth = new ExternalAuth(registry);
    var two = new TwoFactor(registry);
    var mail = new Emails(registry);
    var targets = new DeployTargets<>(registry, String.class);
    var errors =
        List.of(
            assertThrows(IllegalStateException.class, auth::getProvider).getMessage(),
            assertThrows(IllegalStateException.class, () -> auth.verifyUserToken("none"))
                .getMessage(),
            assertThrows(IllegalStateException.class, two::getProvider).getMessage(),
            assertThrows(IllegalStateException.class, mail::getTransport).getMessage(),
            assertThrows(IllegalStateException.class, () -> targets.requireProvider("absent"))
                .getMessage());
    assertEquals(ref.required("errors"), mapper.valueToTree(errors));
    java.util.function.Supplier<JsonNode> status =
        () ->
            mapper.valueToTree(
                List.of(
                    auth.hasProvider(),
                    two.hasProvider(),
                    mail.hasTransport(),
                    targets.hasProvider("docs")));
    assertEquals(ref.required("before"), status.get());
    auth.setProvider(
        token ->
            token.equals("valid")
                ? Optional.of(new ExternalAuth.User("abc", "test@example.invalid"))
                : Optional.empty());
    two.setProvider(
        new TwoFactor.Provider() {
          public String generateSecret() {
            return "sample";
          }

          public TwoFactor.Urls getUrls(TwoFactor.UrlParams params) {
            assertEquals(ref.required("params"), mapper.valueToTree(params));
            return new TwoFactor.Urls(params.username(), params.service());
          }

          public TwoFactor.Result verify(TwoFactor.VerifyParams params) {
            assertEquals(ref.required("verify"), mapper.valueToTree(params));
            return new TwoFactor.Result(
                params.token().equals("123456"), params.afterTimeStep() + 1, null);
          }
        });
    mail.setTransport(
        msg -> {
          assertEquals("a@example.invalid", msg.from().address());
          assertEquals("hello", msg.text());
          return new Emails.Result(
              List.of(msg.to().getFirst().address()), List.of(), msg.subject(), null);
        });
    targets.setProvider("docs", "first");
    targets.setProvider("api", "second");
    targets.setProvider("docs", "latest");
    registry.validateBonds();
    assertEquals(ref.required("after"), status.get());
    assertEquals(
        ref.required("user"), mapper.valueToTree(auth.verifyUserToken("valid").orElseThrow()));
    assertEquals(ref.required("invalid").isNull(), auth.verifyUserToken("invalid").isEmpty());
    assertEquals(
        ref.required("urls"),
        mapper.valueToTree(
            two.getUrls(new TwoFactor.UrlParams("reader", "test", two.generateSecret()))));
    assertEquals(
        ref.required("result"),
        mapper.valueToTree(
            two.verify(
                new TwoFactor.VerifyParams(two.generateSecret(), "123456", 8L, List.of(1, 2)))));
    assertEquals(
        ref.required("sent"),
        mapper.valueToTree(
            mail.sendMail(
                new Emails.Message("a@example.invalid", "b@example.invalid", "subject", "hello"))));
    assertEquals(ref.required("names"), mapper.valueToTree(targets.listProviders().keySet()));
    assertEquals(ref.required("selected").textValue(), targets.requireProvider("docs"));
    assertEquals(ref.required("absent").isNull(), targets.getProvider("absent").isEmpty());
  }
}
