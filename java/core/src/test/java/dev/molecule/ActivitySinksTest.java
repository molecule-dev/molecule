package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.net.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ActivitySinksTest {
  @Test
  void publishedSinks() throws Exception {
    var mapper = new ObjectMapper();
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    var requests = new java.util.concurrent.CopyOnWriteArrayList<List<Object>>();
    server.createContext(
        "/event",
        exchange -> {
          try (exchange) {
            var headers = exchange.getRequestHeaders();
            requests.add(
                List.of(
                    exchange.getRequestMethod(),
                    headers.getFirst("Content-Type"),
                    headers.getFirst("Authorization"),
                    headers.getFirst("X-Molecule-App-Id"),
                    mapper.readTree(exchange.getRequestBody())));
            exchange.sendResponseHeaders(204, -1);
          }
        });
    server.start();
    try {
      String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/event";
      var node =
          new ProcessBuilder("node", "../reference/activity-sinks.mjs", url)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var data = mapper.readTree(node.getInputStream());
      assertEquals(0, node.waitFor());
      var event = mapper.treeToValue(data.required("event"), Activity.Event.class);
      var logs = new ArrayList<List<Object>>();
      Logging.Logger logger =
          (level, args) -> {
            assertEquals(Logging.Level.info, level);
            logs.add(Arrays.asList(args));
          };
      ActivitySinks.console(logger).record(event);
      ActivitySinks.http(logger, url, "fixture", "demo").record(event);
      assertEquals(data.required("logs"), mapper.valueToTree(logs));
      assertFalse(logs.toString().contains("private"));
      assertEquals(2, requests.size());
      assertEquals(requests.getFirst(), requests.getLast());
    } finally {
      server.stop(0);
    }
  }
}
