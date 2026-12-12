package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import dev.molecule.ProcessLifecycle.*;
import java.net.URI;
import java.net.http.*;
import java.nio.file.Path;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.context.WebServerApplicationContext;
import org.springframework.context.annotation.Bean;

class LifecycleTest {
  @TempDir Path temp;

  static LifecycleService create() {
    return new LifecycleService(Clock.fixed(Instant.EPOCH, ZoneOffset.UTC), 2);
  }

  static class Config {
    @Bean
    LifecycleService fixedLifecycle() {
      return create();
    }
  }

  @Test
  void lifecycleContracts() throws Exception {
    var mapper = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var proc =
        new ProcessBuilder("node", "../reference/lifecycle.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = mapper.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    var registry = new BondRegistry();
    var api = new ProcessLifecycle(registry);
    var rows = new ArrayList<Object>();
    rows.add(api.hasProvider());
    var error = assertThrows(IllegalStateException.class, api::getProvider);
    rows.add(List.of(error.getMessage(), error.getCause().getMessage()));
    List<String> log = new ArrayList<>();
    api.registerDrainHook(new DrainHook("second", log::add, null, null));
    api.registerDrainHook(
        new DrainHook(
            "first",
            reason -> {
              throw new IllegalStateException("offline");
            },
            -1,
            null));
    api.registerShutdownHook(new ShutdownHook("end", () -> log.add("stop"), null, null));
    api.registerShutdownHook(new ShutdownHook("slow", () -> Thread.sleep(10000), -1, 15L));
    api.registerWarmupStep(new WarmupStep("ok", () -> {}, null));
    api.registerWarmupStep(
        new WarmupStep(
            "fail",
            () -> {
              throw new IllegalStateException("offline");
            },
            null));
    var optional =
        new Check(
            "optional",
            () -> {
              throw new IllegalStateException("offline");
            },
            null,
            false,
            null);
    api.registerLivenessCheck(optional);
    api.registerReadinessCheck(new Check("cancel", optional.check(), null, null, null)).run();
    api.registerReadinessCheck(new Check("db", () -> new Result(true, "ok"), null, null, null));
    api.setProvider(create());
    var old = api.registerReadinessCheck(optional);
    var provider = create();
    new ProcessLifecycle(registry).setProvider(provider);
    Collections.addAll(
        rows, api.hasProvider(), provider.state(), api.isWarm(), api.isReady(), api.isLive());
    old.run();
    old.run();
    provider.markReady();
    Collections.addAll(rows, api.runWarmup(), api.isWarm(), api.isReady(), api.isReady());
    var release = api.beginRequest();
    var end = api.beginRequest();
    release.run();
    release.run();
    Collections.addAll(rows, api.inFlightRequests(), provider.waitForRequestsToDrain(1));
    var remove =
        api.registerReadinessCheck(
            new Check(
                "late",
                () -> {
                  Thread.sleep(10000);
                  return null;
                },
                15L,
                null,
                null));
    rows.add(api.isReady());
    remove.run();
    Collections.addAll(rows, api.isReady(), api.isReady());
    api.startDraining("quit");
    Collections.addAll(
        rows,
        api.isReady(),
        api.isDraining(),
        api.runDrainHooks("quit"),
        api.runDrainHooks("again"),
        api.runShutdownHooks(null),
        api.runShutdownHooks("again"),
        api.isLive());
    end.run();
    Collections.addAll(rows, provider.waitForRequestsToDrain(10), log);
    assertEquals(data.get("rows"), mapper.readTree(mapper.writeValueAsBytes(rows)));
    api.resetRegistrationsForTests();
    api.setProvider(create());
    assertTrue(api.runWarmup().steps().isEmpty());
    try (var context =
            new SpringApplication(Config.class, BootTest.App.class)
                .run(
                    "--server.address=127.0.0.1",
                    "--server.port=0",
                    "--SQLITE_PATH=" + temp.resolve("test.db"),
                    "--molecule.process-lifecycle=express");
        var client = HttpClient.newHttpClient()) {
      var live = new ProcessLifecycle(context.getBean(BondRegistry.class));
      live.runWarmup();
      var port = ((WebServerApplicationContext) context).getWebServer().getPort();
      int index = 0;
      for (var row : data.get("http")) {
        if (index == 3) live.startDraining("quit");
        if (index == 4) live.runShutdownHooks(null);
        var url = URI.create("http://127.0.0.1:" + port + row.path("path").asText());
        var response =
            client.send(
                HttpRequest.newBuilder(url).GET().build(), HttpResponse.BodyHandlers.ofString());
        assertEquals(row.get("code").asInt(), response.statusCode());
        assertEquals(
            row.get("Cache-Control").asText(),
            response.headers().firstValue("Cache-Control").orElseThrow());
        if (index >= 3)
          assertEquals("close", response.headers().firstValue("Connection").orElseThrow());
        assertEquals(row.get("body"), mapper.readTree(response.body()));
        index++;
      }
      assertEquals(5, index);
    }
  }
}
