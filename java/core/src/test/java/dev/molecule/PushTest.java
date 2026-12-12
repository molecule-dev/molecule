package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.PushNotifications.*;
import java.io.IOException;
import java.util.*;
import org.junit.jupiter.api.Test;

class PushTest {
  static Result result(String platform, String token, Payload payload, Options options) {
    return new Result(
        201, Map.of("platform", platform), token + "/" + payload.title() + "/" + options.ttl());
  }

  record Mobile(String platform) implements NativeProvider {
    public Result send(String token, Payload payload, Options options) throws IOException {
      if (token.equals("reject")) throw new IOException("offline");
      return result(platform, token, payload, options);
    }

    public List<Outcome<String>> sendMany(List<String> tokens, Payload payload, Options options) {
      return tokens.stream()
          .map(
              t -> {
                try {
                  return new Outcome<>(t, send(t, payload, options), null);
                } catch (IOException error) {
                  return new Outcome<>(t, null, error);
                }
              })
          .toList();
    }
  }

  static class Web implements PushNotifications.Provider {
    String key;

    public void configure(VapidConfig config) {
      key = config.publicKey();
    }

    public Optional<String> getPublicKey() {
      return Optional.ofNullable(key);
    }

    public VapidKeys generateVapidKeys() {
      return new VapidKeys("public", "fixture");
    }

    public Result send(Subscription s, Payload p, Options o) {
      return result("web", s.endpoint(), p, o);
    }

    public List<Outcome<Subscription>> sendMany(List<Subscription> subs, Payload p, Options o) {
      return subs.stream().map(s -> new Outcome<>(s, send(s, p, o), null)).toList();
    }
  }

  final ObjectMapper mapper = new ObjectMapper();
  final PushNotifications api = new PushNotifications(new BondRegistry());
  final Payload payload = new Payload("Hello", null);
  final Options options = new Options(120, null, null);

  JsonNode results(List<Target> targets) {
    var rows = mapper.createArrayNode();
    for (var row : api.sendToDevices(targets, payload, options)) {
      var target = row.target();
      rows.add(
          mapper.<JsonNode>valueToTree(
              Arrays.asList(
                  target.id(),
                  row.platform(),
                  PushNotifications.extractNativeToken(target.pushSubscription()).orElse(null),
                  row.error() == null ? row.result() : row.error().getMessage())));
    }
    return rows;
  }

  @Test
  void dispatchByDevice() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/push.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = mapper.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    var targets = List.of(mapper.treeToValue(data.get("targets"), Target[].class));
    assertEquals(65, targets.size());
    assertEquals(data.get("missing"), results(targets));
    api.setProvider(new Web());
    for (var platform : List.of("apn", "fcm"))
      api.setNativeProvider(platform, new Mobile(platform));
    var keys = api.generateVapidKeys();
    api.configure(new VapidConfig("nobody@example.invalid", keys.publicKey(), keys.privateKey()));
    var values =
        new ArrayList<>(
            List.<Object>of(
                api.hasProvider(),
                api.hasNativeProvider("fcm"),
                api.getPublicKey().orElseThrow(),
                api.fetchPublicKey().orElseThrow()));
    api.setProvider(
        new Web() {
          @Override
          public Optional<String> fetchPublicKey() {
            return Optional.of("remote");
          }
        });
    values.add(api.fetchPublicKey().orElseThrow());
    assertEquals(data.get("keys"), mapper.<JsonNode>valueToTree(values));
    var batch =
        api.sendMany(
            List.of(mapper.convertValue(targets.get(10).pushSubscription(), Subscription.class)),
            payload,
            options);
    assertEquals(
        data.get("batch"),
        mapper.<JsonNode>valueToTree(batch.stream().map(Outcome::result).toList()));
    assertEquals(data.get("results"), results(targets));
  }
}
