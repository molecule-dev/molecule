package dev.molecule;

import java.util.*;
import java.util.regex.Pattern;

/** Docker Compose staging driver and artifact generator (@molecule/api-staging-docker-compose). */
public final class DockerComposeStaging {
  public static final String NODE_DEPLOYMENT_IMAGE = "node:22.23.4-trixie-slim";
  public static final int REQUIRED_COMPOSE_MAJOR = 2;
  public static final int REQUIRED_COMPOSE_MINOR = 24;
  private static final Pattern SAFE_SLUG = Pattern.compile("^[a-z0-9][a-z0-9-]{0,62}$");
  private static final Pattern VERSION_RE = Pattern.compile("v?(\\d+)\\.(\\d+)\\.(\\d+)");

  private DockerComposeStaging() {}

  public record ComposeVersion(int major, int minor) {}

  public record ContainerStatus(String service, String state, String health) {}

  public record ComposeSpec(
      String slug,
      int apiPort,
      int appPort,
      int dbPort,
      String database,
      Map<String, String> env) {}

  public static String assertSafeSlug(String slug) {
    if (slug == null || !SAFE_SLUG.matcher(slug).matches()) {
      throw new IllegalArgumentException(
          "Unsafe staging environment slug: \"" + slug + "\" — expected [a-z0-9-] only");
    }
    return slug;
  }

  public static ComposeVersion parseComposeVersion(String output) {
    if (output == null) return null;
    var m = VERSION_RE.matcher(output);
    if (!m.find()) return null;
    return new ComposeVersion(Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)));
  }

  public static boolean isComposeVersionSufficient(ComposeVersion version) {
    if (version == null) return false;
    if (version.major() != REQUIRED_COMPOSE_MAJOR) {
      return version.major() > REQUIRED_COMPOSE_MAJOR;
    }
    return version.minor() >= REQUIRED_COMPOSE_MINOR;
  }

  /** Deterministic FNV-1a 32-bit port derivation matching published fallbackPort(). */
  public static int fallbackPort(int base, String slug, int range) {
    int hash = 0x811c9dc5;
    for (int i = 0; i < slug.length(); i++) {
      hash ^= slug.charAt(i);
      hash *= 0x01000193;
    }
    long unsigned = Integer.toUnsignedLong(hash);
    return base + (int) (unsigned % range);
  }

  public static int fallbackPort(int base, String slug) {
    return fallbackPort(base, slug, 100);
  }

  public static boolean isContainerHealthy(ContainerStatus container) {
    if (container == null) return false;
    if (container.health() != null && !container.health().isEmpty()) {
      return "healthy".equals(container.health());
    }
    return "running".equals(container.state());
  }

  public static String containerStatus(ContainerStatus container) {
    if (container == null) return "not found";
    return (container.health() != null && !container.health().isEmpty())
        ? container.health()
        : container.state();
  }

  public static String generateComposeFile(ComposeSpec spec) {
    String slug = assertSafeSlug(spec.slug());
    var sb = new StringBuilder();
    sb.append("name: molecule-").append(slug).append("\n");
    sb.append("services:\n");
    sb.append("  api:\n");
    sb.append("    build:\n      context: ./api\n      dockerfile: Dockerfile\n");
    sb.append("    ports:\n      - \"127.0.0.1:").append(spec.apiPort()).append(":4000\"\n");
    sb.append("    healthcheck:\n");
    sb.append(
        "      test: [\"CMD-SHELL\", \"wget -qO- http://127.0.0.1:4000/health || exit 1\"]\n");
    sb.append("      interval: 5s\n      timeout: 3s\n      retries: 10\n");
    sb.append("  app:\n");
    sb.append("    build:\n      context: ./app\n      dockerfile: Dockerfile\n");
    sb.append("    ports:\n      - \"127.0.0.1:").append(spec.appPort()).append(":80\"\n");
    sb.append("    depends_on:\n      api:\n        condition: service_healthy\n");
    sb.append("    healthcheck:\n");
    sb.append("      test: [\"CMD-SHELL\", \"wget -qO- http://127.0.0.1:80/ || exit 1\"]\n");
    sb.append("      interval: 5s\n      timeout: 3s\n      retries: 10\n");
    if ("postgresql".equalsIgnoreCase(spec.database())) {
      sb.append("  db:\n");
      sb.append("    image: postgres:16-alpine\n");
      sb.append("    ports:\n      - \"127.0.0.1:").append(spec.dbPort()).append(":5432\"\n");
      sb.append("    healthcheck:\n");
      sb.append("      test: [\"CMD-SHELL\", \"pg_isready -U postgres\"]\n");
      sb.append("      interval: 5s\n      timeout: 3s\n      retries: 10\n");
    }
    return sb.toString();
  }

  public static String generateApiDockerfile() {
    return "FROM "
        + NODE_DEPLOYMENT_IMAGE
        + "\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --omit=dev\nCOPY dist ./dist\nEXPOSE 4000\nCMD [\"node\", \"dist/server.js\"]\n";
  }

  public static String generateAppDockerfile() {
    return "FROM "
        + NODE_DEPLOYMENT_IMAGE
        + " AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nFROM nginx:alpine\nCOPY --from=build /app/dist /usr/share/nginx/html\nCOPY nginx.conf /etc/nginx/conf.d/default.conf\nEXPOSE 80\n";
  }

  public static String generateNginxConf(String apiUpstream) {
    String upstream =
        apiUpstream == null || apiUpstream.isBlank() ? "http://api:4000" : apiUpstream;
    return "server {\n  listen 80;\n  root /usr/share/nginx/html;\n  index index.html;\n  location /api/ {\n    proxy_pass "
        + upstream
        + ";\n  }\n  location / {\n    try_files $uri $uri/ /index.html;\n  }\n}\n";
  }
}
