package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.util.*;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.socket.*;
import org.springframework.web.socket.config.annotation.*;
import org.springframework.web.socket.handler.TextWebSocketHandler;

@Configuration(proxyBeanMethods = false)
@org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
    name = "molecule.realtime",
    havingValue = "true")
@EnableWebSocket
public class RealtimeConfiguration implements WebSocketConfigurer {
  public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
    registry.addHandler(new Rooms(), "/api/realtime");
  }

  static final class Rooms extends TextWebSocketHandler {
    private final Map<String, Set<WebSocketSession>> rooms = new HashMap<>();
    private final ObjectMapper json = new ObjectMapper();

    private TextMessage frame(String event, Object data) throws IOException {
      return new TextMessage(
          json.writeValueAsString(Map.of("event", "molecule:" + event, "data", data)));
    }

    @Override
    protected synchronized void handleTextMessage(WebSocketSession client, TextMessage message)
        throws IOException {
      var input = json.readTree(message.getPayload());
      String room = input.path("data").path("room").asText("");
      if (!"molecule:join".equals(input.path("event").asText())) return;
      if (!room.matches("[a-zA-Z0-9_-]{1,128}")
          || rooms.values().stream().filter(set -> set.contains(client)).count() >= 32) {
        client.sendMessage(frame("join-denied", Map.of("room", room)));
        return;
      }
      var clients = rooms.computeIfAbsent(room, ignored -> new LinkedHashSet<>());
      clients.add(client);
      client.sendMessage(frame("joined", Map.of("room", room)));
      publish(room, clients);
    }

    private void publish(String room, Set<WebSocketSession> clients) throws IOException {
      int previous;
      do {
        previous = clients.size();
        var presence = clients.stream().map(c -> Map.of("id", c.getId())).toList();
        var update = frame("presence", Map.of("room", room, "presence", presence));
        for (var iterator = clients.iterator(); iterator.hasNext(); ) {
          var client = iterator.next();
          if (!client.isOpen()) {
            iterator.remove();
            continue;
          }
          try {
            client.sendMessage(update);
          } catch (IllegalStateException | IOException closed) {
            // Tomcat can still report OPEN while its remote endpoint is already closed.
            iterator.remove();
            System.getLogger(Rooms.class.getName())
                .log(
                    System.Logger.Level.DEBUG,
                    "Presence recipient disconnected during delivery",
                    closed);
          }
        }
      } while (!clients.isEmpty() && clients.size() != previous);
    }

    @Override
    public synchronized void afterConnectionClosed(WebSocketSession client, CloseStatus status)
        throws IOException {
      for (var entry : rooms.entrySet())
        if (entry.getValue().remove(client)) publish(entry.getKey(), entry.getValue());
      rooms.values().removeIf(Set::isEmpty);
    }
  }
}
