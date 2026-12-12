package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import java.util.*;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.annotation.Bean;
import org.springframework.context.event.*;
import org.springframework.core.env.Environment;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.filter.OncePerRequestFilter;

@RestController
@ConditionalOnProperty(name = "molecule.process-lifecycle", havingValue = "express")
public class LifecycleRoutes {
  @FunctionalInterface
  public interface DrainingHeaders {
    Map<String, String> headers();
  }

  private final ProcessLifecycle.Provider provider;
  private final long shutdownTimeoutMs;
  private final DrainingHeaders drainingHeaders;
  private final ObjectMapper json =
      new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);

  @Bean
  @ConditionalOnMissingBean(ProcessLifecycle.Provider.class)
  static LifecycleService processLifecycleProvider() {
    return new LifecycleService();
  }

  public LifecycleRoutes(
      ProcessLifecycle.Provider provider,
      Environment env,
      ObjectProvider<DrainingHeaders> drainingHeaders) {
    this.provider = provider;
    this.shutdownTimeoutMs =
        env.getProperty(
            "SHUTDOWN_TIMEOUT_MS", Long.class, LifecycleService.DEFAULT_SHUTDOWN_TIMEOUT_MS);
    this.drainingHeaders = drainingHeaders.getIfAvailable();
  }

  @org.springframework.context.event.EventListener(ApplicationReadyEvent.class)
  public void ready() {
    provider.markReady();
  }

  @org.springframework.context.event.EventListener(ContextClosedEvent.class)
  public void stop() {
    provider.startDraining("shutdown");
    provider.runDrainHooks("shutdown");
    try {
      if (!provider.waitForRequestsToDrain(shutdownTimeoutMs))
        System.getLogger(LifecycleRoutes.class.getName())
            .log(System.Logger.Level.WARNING, "Pending requests during shutdown");
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
    } finally {
      provider.runShutdownHooks("shutdown");
    }
  }

  @Bean
  OncePerRequestFilter lifecycleRequests() {
    return new OncePerRequestFilter() {
      @Override
      protected void doFilterInternal(
          HttpServletRequest request, HttpServletResponse response, FilterChain chain)
          throws IOException, ServletException {
        var path = request.getRequestURI().substring(request.getContextPath().length());
        boolean probe = path.equals("/health/live") || path.equals("/health/ready");
        Runnable release = probe ? () -> {} : provider.beginRequest();
        try {
          if (provider.isDraining()) response.setHeader("Connection", "close");
          chain.doFilter(request, response);
        } finally {
          if (!request.isAsyncStarted()) release.run();
          else
            try {
              request
                  .getAsyncContext()
                  .addListener(
                      new AsyncListener() {
                        public void onComplete(AsyncEvent e) {
                          release.run();
                        }

                        public void onError(AsyncEvent e) {
                          release.run();
                        }

                        public void onTimeout(AsyncEvent e) {
                          release.run();
                        }

                        public void onStartAsync(AsyncEvent e) {
                          e.getAsyncContext().addListener(this);
                        }
                      });
            } catch (IllegalStateException completed) {
              release.run();
            }
        }
      }
    };
  }

  @GetMapping("/health/live")
  public ResponseEntity<?> live() {
    var report = provider.isLive();
    return ResponseEntity.status(report.live() ? 200 : 503)
        .cacheControl(CacheControl.noStore())
        .body(
            Map.of(
                "status",
                report.live() ? "live" : "not_live",
                "uptimeMs",
                report.uptimeMs(),
                "checks",
                json.valueToTree(report.checks())));
  }

  @GetMapping("/health/ready")
  public ResponseEntity<?> readiness() {
    var report = provider.isReady();
    var response =
        ResponseEntity.status(report.ready() ? 200 : 503).cacheControl(CacheControl.noStore());
    if (report.draining()) {
      response.header("Connection", "close");
      if (drainingHeaders != null) {
        var extra = drainingHeaders.headers();
        if (extra != null) extra.forEach(response::header);
      }
    }
    return response.body(
        Map.of(
            "status",
            report.ready() ? "ready" : report.draining() ? "draining" : "not_ready",
            "state",
            report.state(),
            "warm",
            report.warm(),
            "inFlightRequests",
            report.inFlightRequests(),
            "checks",
            json.valueToTree(report.checks())));
  }
}
