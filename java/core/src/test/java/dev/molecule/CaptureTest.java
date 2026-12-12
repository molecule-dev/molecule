package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.Sms.*;
import java.io.IOException;
import java.util.*;
import org.junit.jupiter.api.Test;

class CaptureTest {
  @Test
  void publishedCapture() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/capture.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var registry = new BondRegistry();
    var sms = new Sms(registry);
    var capture = new Capture(registry);
    var activity = new Activity(registry);
    var rows = new ArrayList<Object>();
    var events = new ArrayList<Object>();
    rows.add(sms.hasProvider());
    rows.add(assertThrows(IllegalStateException.class, sms::getProvider).getMessage());
    new Analytics(registry)
        .setProvider(
            new Analytics.Sink() {
              public void identify(Analytics.User user) {
                fail();
              }

              public void page(Analytics.Page page) {
                fail();
              }

              public void track(Analytics.Event event) {
                rows.add(
                    List.of(
                        event.name(),
                        event.properties().get("operation"),
                        event.properties().get("errorName")));
              }
            });
    activity.setSink(
        event -> {
          assertEquals(event.id(), UUID.fromString(event.id()).toString());
          assertNotNull(java.time.Instant.parse(event.timestamp()));
          if (event.status() == Activity.Status.captured)
            assertEquals(
                "captured-" + event.id(),
                event.result() instanceof Result r
                    ? r.id()
                    : ((Emails.Result) event.result()).messageId());
          events.add(
              Arrays.asList(
                  event.type(),
                  event.status(),
                  event.recipient(),
                  event.summary(),
                  event.payload() instanceof Message m
                      ? m.message()
                      : ((Emails.Message) event.payload()).subject(),
                  event.result() instanceof Map<?, ?> m ? m.get("error") : null));
        });
    var sink = capture.sms(null);
    sms.setProvider(sink);
    rows.add(sms.hasProvider());
    rows.add(sms.getProvider() == sink);
    var first = sms.send("a", "hello", null);
    rows.add(first.status());
    rows.add(first.to());
    rows.add(sms.getStatus(first.id()).status());
    sms.setProvider(
        capture.sms(
            new Sms.Provider() {
              public Result send(String to, String message, Options options) throws IOException {
                if (to.equals("b")) throw new IOException("offline");
                return new Result(to, to.equals("c") ? State.failed : State.delivered, to);
              }

              public Bulk sendBulk(List<Message> messages) {
                return fail();
              }

              public Status getStatus(String id) {
                return new Status(id, State.delivered, null, null);
              }
            }));
    rows.add(
        sms.sendBulk(
            List.of("a", "b", "c").stream().map(to -> new Message(to, "bulk", null)).toList()));
    rows.add(sms.getStatus("a").status());
    var message =
        new Emails.Message(
            null,
            List.of(
                new Emails.Address(null, "a@example.invalid"),
                new Emails.Address(null, "b@example.invalid")),
            List.of(),
            List.of(),
            null,
            "subject",
            "hello",
            null,
            List.of(),
            null,
            null,
            null);
    var mail = capture.email(null).sendMail(message);
    rows.add(mail.accepted());
    rows.add(mail.rejected());
    capture.email(m -> new Emails.Result(List.of(), List.of(), "sent", null)).sendMail(message);
    rows.add(
        assertThrows(
                IOException.class,
                () ->
                    capture
                        .email(
                            m -> {
                              throw new IOException("private");
                            })
                        .sendMail(message))
            .getMessage());
    activity.setSink(
        event -> {
          throw new IOException("sink offline");
        });
    capture.email(null).sendMail(message);
    assertEquals(expected, mapper.valueToTree(Map.of("rows", rows, "events", events)));
  }
}
