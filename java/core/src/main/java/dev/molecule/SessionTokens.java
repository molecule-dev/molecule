package dev.molecule;

import java.util.Optional;

public interface SessionTokens {
  record Claims(String id, String userId, String deviceId, long iat, long exp) {}

  String sign(Claims session);

  Optional<Claims> verify(String token, long now);
}
