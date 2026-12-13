package dev.molecule;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.net.URI;
import java.time.Instant;
import java.util.*;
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

  public static URI resolveRedisUri(java.util.function.Function<String, String> env) {
    String url = env.apply("REDIS_URL");
    if (url != null && !url.isBlank()) return URI.create(url);
    String host = Objects.requireNonNullElse(env.apply("REDIS_HOST"), "localhost");
    String port = Objects.requireNonNullElse(env.apply("REDIS_PORT"), "6379");
    String pass = env.apply("REDIS_PASSWORD");
    String db = env.apply("REDIS_DB");
    String auth = pass != null && !pass.isEmpty() ? ":" + pass + "@" : "";
    String path = db != null && !db.isEmpty() ? "/" + db : "";
    return URI.create("redis://" + auth + host + ":" + port + path);
  }

  public static String resolveMemcachedServers(java.util.function.Function<String, String> env) {
    String servers = env.apply("MEMCACHED_SERVERS");
    if (servers != null && !servers.isBlank()) return servers;
    String host = Objects.requireNonNullElse(env.apply("MEMCACHED_HOST"), "localhost");
    String port = Objects.requireNonNullElse(env.apply("MEMCACHED_PORT"), "11211");
    return host + ":" + port;
  }

  public static Cache redis(URI url, String prefix) {
    var client = new JedisPooled(url);
    return new Cache() {
      public Optional<JsonNode> get(String key) {
        try {
          return decode(client.get(prefix + key));
        } catch (redis.clients.jedis.exceptions.JedisException degraded) {
          return Optional.empty();
        }
      }

      @Override
      public Map<String, JsonNode> getMany(Collection<String> keys) {
        if (keys == null || keys.isEmpty()) return Map.of();
        var keyList = new ArrayList<>(keys);
        var fullKeys = keyList.stream().map(k -> prefix + k).toArray(String[]::new);
        try {
          var values = client.mget(fullKeys);
          var result = new LinkedHashMap<String, JsonNode>();
          for (int i = 0; i < keyList.size(); i++) {
            var val = decode(values.get(i));
            if (val.isPresent()) result.put(keyList.get(i), val.get());
          }
          return result;
        } catch (redis.clients.jedis.exceptions.JedisException degraded) {
          return Map.of();
        }
      }

      @Override
      public void ping() throws IOException {
        try {
          if (!"PONG".equalsIgnoreCase(client.ping())) throw new IOException("Redis ping failed");
        } catch (Exception e) {
          throw new IOException("Redis ping failed", e);
        }
      }

      public void set(String key, JsonNode value, int seconds) {
        set(key, value, new Options(seconds, null));
      }

      private void put(String key, String value, int seconds) {
        if (seconds == 0) client.set(key, value);
        else client.setex(key, seconds, value);
      }

      private void detach(String key) {
        String index = prefix + "_tags:" + key;
        var tags = decode(client.get(index));
        if (tags.isEmpty()) return;
        for (var tag : tags.get()) client.srem(prefix + "_tag:" + tag.asText(), key);
        client.del(index);
      }

      public void set(String key, JsonNode value, Options options) {
        int ttl = options.ttl() == null ? 0 : options.ttl();
        detach(key);
        put(prefix + key, value.toString(), ttl);
        if (!options.tags().isEmpty()) {
          for (String tag : options.tags()) client.sadd(prefix + "_tag:" + tag, key);
          put(prefix + "_tags:" + key, JSON.valueToTree(options.tags()).toString(), ttl);
        }
      }

      public void invalidateTag(String tag) {
        String index = prefix + "_tag:" + tag;
        for (String key : client.smembers(index)) delete(key);
        client.del(index);
      }

      public void clear() {
        if (prefix.isEmpty())
          throw new IllegalStateException("A cache namespace is required for clear");
        var params = new redis.clients.jedis.params.ScanParams().match(prefix + "*").count(200);
        String cursor = "0";
        do {
          var result = client.scan(cursor, params);
          cursor = result.getCursor();
          var keys =
              result.getResult().stream()
                  .filter(key -> key.startsWith(prefix))
                  .toArray(String[]::new);
          if (keys.length > 0) client.unlink(keys);
        } while (!cursor.equals("0"));
      }

      public boolean delete(String key) {
        detach(key);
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
      private final String versionKey = prefix + "__version__";
      private long version, readAt;
      private final net.spy.memcached.transcoders.Transcoder<String> strings =
          new net.spy.memcached.transcoders.Transcoder<>() {
            public boolean asyncDecode(net.spy.memcached.CachedData value) {
              return false;
            }

            public int getMaxSize() {
              return net.spy.memcached.CachedData.MAX_SIZE;
            }

            public String decode(net.spy.memcached.CachedData value) {
              // The npm memcached transport escapes each physical line break in tag logs.
              return new String(value.getData(), java.nio.charset.StandardCharsets.UTF_8)
                  .replace("\\\n", "\n")
                  .replace("\\\r", "\r");
            }

            public net.spy.memcached.CachedData encode(String text) {
              return new net.spy.memcached.CachedData(
                  0,
                  text.replace("\n", "\\\n")
                      .replace("\r", "\\\r")
                      .getBytes(java.nio.charset.StandardCharsets.UTF_8),
                  getMaxSize());
            }
          };

      private synchronized String namespace() {
        long now = System.currentTimeMillis();
        if (version == 0 || now - readAt >= 30000) {
          var raw = client.get(versionKey, strings);
          if (raw == null) {
            await(client.add(versionKey, 0, "1", strings));
            raw = client.get(versionKey, strings);
          }
          try {
            version = Math.max(1, Long.parseLong(raw));
          } catch (NumberFormatException malformed) {
            version = 1;
          }
          readAt = now;
        }
        return prefix + "v" + version + ":";
      }

      public synchronized void clear() {
        namespace();
        long next = client.incr(versionKey, 1);
        if (next < 0) {
          next = version + 1;
          await(client.add(versionKey, 0, Long.toString(next), strings));
        }
        version = next;
        readAt = System.currentTimeMillis();
      }

      private void write(String key, int expiry, String data) {
        if (!await(client.set(key, expiry, data, strings)))
          throw new IllegalStateException("Cache write rejected");
      }

      public Optional<JsonNode> get(String key) {
        try {
          return decode(client.get(namespace() + key, strings));
        } catch (RuntimeException degraded) {
          return Optional.empty();
        }
      }

      @Override
      public Map<String, JsonNode> getMany(Collection<String> keys) {
        if (keys == null || keys.isEmpty()) return Map.of();
        try {
          String ns = namespace();
          var fullToShort = new LinkedHashMap<String, String>();
          for (String k : keys) fullToShort.put(ns + k, k);
          var bulk = client.getBulk(fullToShort.keySet(), strings);
          var out = new LinkedHashMap<String, JsonNode>();
          for (var entry : fullToShort.entrySet()) {
            var decoded = decode(bulk.get(entry.getKey()));
            if (decoded.isPresent()) out.put(entry.getValue(), decoded.get());
          }
          return out;
        } catch (RuntimeException degraded) {
          return Map.of();
        }
      }

      @Override
      public void ping() throws IOException {
        var versions = client.getVersions();
        if (versions == null || versions.isEmpty())
          throw new IOException("Memcached server unavailable");
      }

      private void detach(String ns, String key) {
        String reverse = ns + "_tags:" + key;
        String tags = client.get(reverse, strings);
        if (tags == null) return;
        for (String tag : tags.lines().toList()) {
          String index = ns + "_tag:" + tag;
          String members = client.get(index, strings);
          if (members == null) continue;
          var filtered = members.lines().filter(line -> !line.equals(ns + key)).toList();
          if (filtered.isEmpty()) await(client.delete(index));
          else write(index, 0, String.join("\n", filtered) + "\n");
        }
        await(client.delete(reverse));
      }

      public void set(String key, JsonNode value, int seconds) {
        set(key, value, new Options(seconds, null));
      }

      public void set(String key, JsonNode value, Options options) {
        int seconds = options.ttl() == null ? 0 : options.ttl();
        if (seconds < 0) throw new IllegalArgumentException("Negative TTL");
        int expiry =
            seconds > 2592000 ? Math.toIntExact(Instant.now().getEpochSecond() + seconds) : seconds;
        String ns = namespace();
        detach(ns, key);
        write(ns + key, expiry, value.toString());
        if (!options.tags().isEmpty()) {
          for (String tag : options.tags()) {
            String index = ns + "_tag:" + tag;
            String member = ns + key + "\n";
            if (!await(client.append(index, member, strings))
                && !await(client.add(index, 0, member, strings))
                && !await(client.append(index, member, strings)))
              throw new IllegalStateException("Tag index write failed");
          }
          write(ns + "_tags:" + key, expiry, String.join("\n", options.tags()) + "\n");
        }
      }

      public void invalidateTag(String tag) {
        String ns = namespace(), index = ns + "_tag:" + tag;
        String raw = client.get(index, strings);
        if (raw != null)
          for (String full : raw.lines().toList())
            if (full.startsWith(ns)) await(client.delete(full));
        await(client.delete(index));
      }

      public boolean delete(String key) {
        String ns = namespace();
        detach(ns, key);
        return await(client.delete(ns + key));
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
