package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.nio.*;
import java.nio.charset.*;
import java.security.*;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.SecretKeySpec;

public final class ExpressCookies implements CookieParser.Factory {
  private static final ObjectMapper JSON = new ObjectMapper();

  private static String decode(String value) {
    if (!value.contains("%")) return value;
    var output = new StringBuilder();
    for (int i = 0; i < value.length(); ) {
      if (value.charAt(i) != '%') {
        output.append(value.charAt(i++));
        continue;
      }
      ByteBuffer encoded = ByteBuffer.allocate((value.length() - i) / 3);
      while (i < value.length() && value.charAt(i) == '%') {
        if (i + 2 >= value.length()) return value;
        int high = Character.digit(value.charAt(i + 1), 16),
            low = Character.digit(value.charAt(i + 2), 16);
        if (high < 0 || low < 0) return value;
        encoded.put((byte) (high * 16 + low));
        i += 3;
      }
      try {
        output.append(StandardCharsets.UTF_8.newDecoder().decode(encoded.flip()));
      } catch (CharacterCodingException invalid) {
        return value;
      }
    }
    return output.toString();
  }

  private static Object unsign(String signed, List<String> secrets) {
    int split = signed.lastIndexOf('.');
    if (split < 0) return false;
    String value = signed.substring(0, split);
    byte[] supplied = signed.substring(split + 1).getBytes(StandardCharsets.UTF_8);
    if (supplied.length != 43) return false;
    try {
      for (String secret : secrets) {
        var mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        var expected =
            Base64.getEncoder()
                .withoutPadding()
                .encode(mac.doFinal(value.getBytes(StandardCharsets.UTF_8)));
        if (MessageDigest.isEqual(expected, supplied)) return value;
      }
    } catch (GeneralSecurityException ex) {
      throw new IllegalStateException(ex);
    }
    return false;
  }

  private static Object json(Object value) {
    if (value instanceof String text && text.startsWith("j:")) {
      try {
        var result =
            JSON.readerFor(Object.class)
                .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                .readValue(text.substring(2));
        if (result != null
            && !Boolean.FALSE.equals(result)
            && !"".equals(result)
            && !(result instanceof Number n && n.doubleValue() == 0)) return result;
      } catch (com.fasterxml.jackson.core.JsonProcessingException malformed) {
        return value;
      }
    }
    return value;
  }

  public Middleware create(List<String> secret, CookieParser.Options options) {
    if (secret != null
        && (secret.isEmpty() || secret.stream().anyMatch(s -> s == null || s.isEmpty())))
      throw new IllegalArgumentException("Cookie signing secrets must be nonempty");
    List<String> keys = secret == null ? List.of() : List.copyOf(secret);
    return (req, res, next) -> {
      var attrs = req.attributes();
      if (attrs.get("cookies") == null) {
        var cookies = new LinkedHashMap<String, Object>();
        var signed = new LinkedHashMap<String, Object>();
        attrs.put("cookies", cookies);
        attrs.put("signedCookies", signed);
        if (!keys.isEmpty()) attrs.put("secret", keys.getFirst());
        String header = req.header("cookie");
        if (header != null)
          for (String part : header.split(";")) {
            int equals = part.indexOf('=');
            if (equals < 0) continue;
            String key = part.substring(0, equals).replaceAll("^[ \\t]+|[ \\t]+$", "");
            if (cookies.containsKey(key) || signed.containsKey(key)) continue;
            String raw = part.substring(equals + 1).replaceAll("^[ \\t]+|[ \\t]+$", "");
            if (raw.startsWith("\"") && raw.endsWith("\""))
              raw = raw.length() < 2 ? "" : raw.substring(1, raw.length() - 1);
            String value;
            try {
              value =
                  options == null || options.decode() == null
                      ? decode(raw)
                      : options.decode().apply(raw);
            } catch (RuntimeException failure) {
              value = raw;
            }
            if (!keys.isEmpty() && value.startsWith("s:"))
              signed.put(key, json(unsign(value.substring(2), keys)));
            else cookies.put(key, json(value));
          }
      }
      next.proceed();
    };
  }
}
