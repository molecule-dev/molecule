package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;
import org.springframework.web.socket.*;

class RealtimeTest {
  private static WebSocketSession session(String id, AtomicBoolean closing, List<String> frames) {
    return (WebSocketSession)
        Proxy.newProxyInstance(
            RealtimeTest.class.getClassLoader(),
            new Class<?>[] {WebSocketSession.class},
            (proxy, method, args) ->
                switch (method.getName()) {
                  case "hashCode" -> id.hashCode();
                  case "equals" -> proxy == args[0];
                  case "getId" -> id;
                  case "getRemoteAddress", "getUri" -> null;
                  case "getHandshakeHeaders" -> new org.springframework.http.HttpHeaders();
                  case "isOpen" -> true;
                  case "sendMessage" -> {
                    if (closing.get())
                      throw new IllegalStateException("remote endpoint already closed");
                    frames.add(((TextMessage) args[0]).getPayload());
                    yield null;
                  }
                  default -> throw new UnsupportedOperationException(method.getName());
                });
  }

  @Test
  void simultaneousClosePreservesOtherListeners() throws Exception {
    var rooms = new RealtimeConfiguration.Rooms();
    var closing = new AtomicBoolean();
    var frames = new ArrayList<String>();
    var one = session("one", new AtomicBoolean(), new ArrayList<>());
    var two = session("two", closing, new ArrayList<>());
    var three = session("three", new AtomicBoolean(), frames);
    var join = new TextMessage("{\"event\":\"molecule:join\",\"data\":{\"room\":\"shared\"}}");
    for (var client : List.of(one, two, three)) {
      rooms.afterConnectionEstablished(client);
      rooms.handleTextMessage(client, join);
    }
    assertTrue(frames.getLast().contains("one"));
    closing.set(true);
    rooms.afterConnectionClosed(one, CloseStatus.NORMAL);
    assertFalse(frames.getLast().contains("one"));
    assertTrue(frames.getLast().contains("three"));
    assertFalse(frames.getLast().contains("two"));
    rooms.afterConnectionClosed(two, CloseStatus.NORMAL);
    rooms.handleTextMessage(three, join);
    assertFalse(frames.getLast().contains("two"));
  }
}
