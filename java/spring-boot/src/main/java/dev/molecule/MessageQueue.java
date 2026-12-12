package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.Optional;

public interface MessageQueue extends AutoCloseable {
  interface Delivery {
    String id();

    JsonNode body();

    void ack() throws IOException;

    void nack() throws IOException;
  }

  String send(String queue, JsonNode body) throws IOException;

  Optional<Delivery> receive(String queue) throws IOException;

  long size(String queue) throws IOException;

  void purge(String queue) throws IOException;

  @Override
  void close() throws IOException;
}
