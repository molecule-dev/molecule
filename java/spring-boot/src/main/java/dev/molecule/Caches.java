package dev.molecule;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.net.URI;
import java.time.Instant;
import java.util.Optional;
import java.util.concurrent.*;
import net.spy.memcached.AddrUtil;
import net.spy.memcached.MemcachedClient;
import redis.clients.jedis.JedisPooled;

public final class Caches {
  private Caches() {}

  private static final ObjectMapper JSON = new ObjectMapper();

  private static Optional<JsonNode> decode(String value) {
    if (value == null) return Optional.empty();
    try {
      return Optional.of(JSON.readTree(value));
    } catch (JsonProcessingException invalid) {
      return Optional.of(JSON.getNodeFactory().textNode(value));
    }
  }

  public static Cache redis(URI url, String prefix) {
    var client = new JedisPooled(url);
    return new Cache() {
      public Optional<JsonNode> get(String key) {
        return decode(client.get(prefix + key));
      }

      public void set(String key, JsonNode value, int seconds) {
        if (seconds == 0) client.set(prefix + key, value.toString());
        else client.setex(prefix + key, seconds, value.toString());
      }

      public boolean delete(String key) {
        return client.del(prefix + key) > 0;
      }

      public void close() {
        client.close();
      }
    };
  }

  public static Cache memcached(String servers, String prefix) throws IOException {
    var client = new MemcachedClient(AddrUtil.getAddresses(servers.replace(',', ' ')));
    return new Cache() {
      public Optional<JsonNode> get(String key) {
        return decode((String) client.get(prefix + key));
      }

      public void set(String key, JsonNode value, int seconds) {
        if (seconds < 0) throw new IllegalArgumentException("Negative TTL");
        var expiry =
            seconds > 2592000 ? Math.toIntExact(Instant.now().getEpochSecond() + seconds) : seconds;
        if (!await(client.set(prefix + key, expiry, value.toString())))
          throw new IllegalStateException("Cache write rejected");
      }

      public boolean delete(String key) {
        return await(client.delete(prefix + key));
      }

      public void close() {
        client.shutdown();
      }
    };
  }

  private static boolean await(Future<Boolean> result) {
    try {
      return result.get(5, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    } catch (ExecutionException | TimeoutException e) {
      throw new IllegalStateException(e);
    }
  }
}
