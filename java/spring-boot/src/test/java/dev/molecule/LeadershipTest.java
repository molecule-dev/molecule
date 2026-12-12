package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.InstanceLeadership.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

@Timeout(30)
class LeadershipTest {
  @Test
  void publishedLeadership() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/leadership.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var expected = mapper.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var rows = new CopyOnWriteArrayList<Object>();
    var attempts = new AtomicInteger();
    var lose = new AtomicReference<Runnable>();
    var acquired = new Semaphore(0);
    try (var api =
        new PostgresLeadership(
            () ->
                new LockSession() {
                  public boolean tryLock() {
                    return attempts.incrementAndGet() > 1;
                  }

                  public void onLost(Runnable listener) {
                    lose.set(listener);
                  }

                  public void release() {
                    rows.add("release");
                  }
                },
            () -> 1)) {
      Runnable snapshot = () -> rows.addAll(List.of(api.state(), api.isLeader()));
      var callbacks =
          new Options(
              () -> {
                rows.add("acquired");
                acquired.release();
              },
              () -> {
                snapshot.run();
                rows.add("lost");
              });
      snapshot.run();
      api.acquire(callbacks);
      api.acquire(callbacks);
      assertTrue(acquired.tryAcquire(3, TimeUnit.SECONDS));
      snapshot.run();
      lose.get().run();
      assertTrue(acquired.tryAcquire(3, TimeUnit.SECONDS));
      snapshot.run();
      api.release();
      api.acquire(callbacks);
      snapshot.run();
      rows.add(attempts.get());
      rows.add(
          assertThrows(
                  IllegalStateException.class,
                  PostgresLeadership.createPostgresLockFactory(null, 0)::open)
              .getMessage());
      assertEquals(expected, mapper.valueToTree(rows));
    }
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void sharedPostgresLock() throws Exception {
    var env = new org.springframework.core.env.StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test", Map.of("molecule.database", "postgresql")));
    var db = new ResourceConfiguration().database(env);
    long id = ThreadLocalRandom.current().nextLong(1, 1L << 48);
    var factory = PostgresLeadership.createPostgresLockFactory(db, id);
    var first = factory.open();
    var second = factory.open();
    var node =
        new ProcessBuilder("node", "../reference/leadership.mjs", Long.toString(id))
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    try (var input = node.inputReader();
        var output = node.outputWriter()) {
      assertTrue(first.tryLock());
      assertFalse(second.tryLock());
      output.write("try\n");
      output.flush();
      assertEquals("false", input.readLine());
      first.release();
      output.write("try\n");
      output.flush();
      assertEquals("true", input.readLine());
      assertFalse(second.tryLock());
      output.write("exit\n");
      output.flush();
      assertTrue(node.waitFor(5, TimeUnit.SECONDS));
      assertEquals(0, node.exitValue());
      assertTrue(second.tryLock());
    } finally {
      node.destroyForcibly();
      first.release();
      second.release();
    }
  }
}
