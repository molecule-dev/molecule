package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.net.URI;
import java.util.*;
import java.util.regex.Pattern;

/**
 * Code sandboxes (Docker, E2B, Fly.io, Sprites), model hosting (Cloud Run, Docker, Koyeb, Modal,
 * RunPod), Git providers (GitHub, GitLab, Gitea, SmolForge), and deploy rollout/target bonds.
 */
public final class SandboxAndHostingBonds {
  private SandboxAndHostingBonds() {}

  // ---- Code Sandboxes (docker, e2b, flyio, flyio-sprites) ----
  public static final List<String> E2B_NON_PUBLIC_IPV4_CIDRS =
      List.of(
          "0.0.0.0/8",
          "10.0.0.0/8",
          "100.64.0.0/10",
          "127.0.0.0/8",
          "169.254.0.0/16",
          "172.16.0.0/12",
          "192.0.0.0/24",
          "192.0.2.0/24",
          "192.168.0.0/16",
          "198.18.0.0/15",
          "198.51.100.0/24",
          "203.0.113.0/24",
          "224.0.0.0/4");
  public static final String FLY_TEMPLATE_PREFIX = "molecule-sandbox-templates";
  public static final String FLY_TEMPLATE_REGION = "auto";
  public static final int FLY_EGRESS_PROBE_EXIT_BLOCKED = 0;
  public static final int FLY_EGRESS_PROBE_EXIT_REACHED = 9;

  public static String classifyE2bEgress(
      boolean allowedOk, boolean blockedHostReached, boolean blockedIpReached) {
    if (!allowedOk) return "inconclusive";
    if (!blockedHostReached && !blockedIpReached) return "filtered";
    return "unfiltered";
  }

  public static String spriteNameFor(String prefix, String projectId) {
    String raw =
        (Objects.requireNonNullElse(prefix, "") + Objects.requireNonNullElse(projectId, ""))
            .toLowerCase(Locale.ROOT)
            .replaceAll("[^a-z0-9-]", "-");
    return raw.length() > 63 ? raw.substring(0, 63) : raw;
  }

  public static String mapSpriteStatus(String status) {
    return switch (Objects.requireNonNullElse(status, "").toLowerCase(Locale.ROOT)) {
      case "running", "warm", "active" -> "running";
      case "cold", "stopped", "sleeping" -> "stopped";
      case "creating", "starting" -> "starting";
      default -> "unknown";
    };
  }

  public static List<String> dockerPublishPorts(List<Integer> ports) {
    var args = new ArrayList<String>();
    if (ports != null) {
      for (int p : ports) {
        args.add("-p");
        args.add("127.0.0.1::" + p);
      }
    }
    return args;
  }

  // ---- Model Hosting (cloud-run, docker, koyeb, modal, runpod) ----
  public static final String CLOUD_RUN_API = "https://run.googleapis.com";
  public static final String MODEL_HOSTING_MANAGED_LABEL = "molecule-model-hosting";
  public static final String MODEL_DOCKER_CONTAINER_PREFIX = "molecule-model-";
  public static final String KOYEB_API = "https://app.koyeb.com";
  public static final String RUNPOD_REST = "https://rest.runpod.io/v1";
  public static final String RUNPOD_GRAPHQL = "https://api.runpod.io/graphql";

  public static String modalEndpointUrl(String workspace, String appName, String functionName) {
    return "https://" + workspace + "--" + appName + "-" + functionName + ".modal.run";
  }

  public static String[] splitDockerImage(String image) {
    int colon = image.lastIndexOf(':');
    int slash = image.lastIndexOf('/');
    if (colon > slash) return new String[] {image.substring(0, colon), image.substring(colon + 1)};
    return new String[] {image, "latest"};
  }

  // ---- Git Providers (github, gitlab, gitea, smolforge) ----
  public static final class GitProviderClients {
    public static JsonNode createRepo(
        String provider, String baseUrl, String token, String name, boolean isPrivate)
        throws IOException {
      String base =
          baseUrl != null && !baseUrl.isBlank()
              ? (baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl)
              : switch (provider) {
                case "github" -> "https://api.github.com";
                case "gitlab" -> "https://gitlab.com/api/v4";
                case "gitea" -> "https://gitea.com/api/v1";
                case "smolforge" -> "https://smolforge.dev/api/v1";
                default -> throw new IllegalArgumentException("Unknown git provider: " + provider);
              };
      String path =
          switch (provider) {
            case "gitlab" -> "/projects";
            default -> "/user/repos";
          };
      String authHeader =
          switch (provider) {
            case "gitlab" -> "PRIVATE-TOKEN";
            default -> "Authorization";
          };
      String authValue =
          switch (provider) {
            case "gitlab" -> token;
            case "gitea" -> "token " + token;
            default -> "Bearer " + token;
          };
      var payload =
          "gitlab".equals(provider)
              ? Map.<String, Object>of("name", name, "visibility", isPrivate ? "private" : "public")
              : Map.<String, Object>of("name", name, "private", isPrivate);
      return AiAgentsAndEmbeddingBonds.postJson(
          URI.create(base + path), Map.of(authHeader, authValue), payload);
    }
  }

  // ---- Deploy Rollout (fly, sandbox) & Deploy Target (s3) ----
  public static final int DEFAULT_SANDBOX_READINESS_POLL_MS = 2000;
  public static final int DEFAULT_SANDBOX_READINESS_TIMEOUT_MS = 120_000;
  private static final Pattern FLY_DUR = Pattern.compile("^(\\d+)(ms|s|m|h)$");

  public static long parseFlyDurationMs(String raw) {
    var m = FLY_DUR.matcher(raw.trim());
    if (!m.matches()) throw new IllegalArgumentException("Invalid Fly duration: " + raw);
    long n = Long.parseLong(m.group(1));
    return switch (m.group(2)) {
      case "ms" -> n;
      case "s" -> n * 1000L;
      case "m" -> n * 60_000L;
      case "h" -> n * 3_600_000L;
      default -> n;
    };
  }

  public static String s3ContentTypeFor(String path) {
    String lower = Objects.requireNonNullElse(path, "").toLowerCase(Locale.ROOT);
    if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
    if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript; charset=utf-8";
    if (lower.endsWith(".css")) return "text/css; charset=utf-8";
    if (lower.endsWith(".json")) return "application/json; charset=utf-8";
    if (lower.endsWith(".svg")) return "image/svg+xml";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".wasm")) return "application/wasm";
    return "application/octet-stream";
  }

  public static String invalidSitePath(String path) {
    if (path == null || !path.startsWith("/")) return "must start with \"/\"";
    if (path.contains("..") || path.contains("\\") || path.contains("\0"))
      return "must not contain path traversal";
    return null;
  }
}
