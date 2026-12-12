package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class DelegationTest {
  private static Object attempt(Runnable f) {
    try {
      f.run();
      return true;
    } catch (IllegalStateException e) {
      return List.of(e.getMessage(), e.getCause() == null ? "" : e.getCause().getMessage());
    }
  }

  private static <T> List<Object> register(BondRegistry registry, RequiredBond<T> api, T provider) {
    var rows =
        new ArrayList<>(
            List.of(
                (Object) api.hasProvider(),
                attempt(api::getProvider),
                attempt(registry::validateBonds)));
    api.setProvider(provider);
    rows.addAll(
        List.of(
            api.hasProvider(), api.getProvider() == provider, attempt(registry::validateBonds)));
    return rows;
  }

  @Test
  void publishedDelegation() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/delegation.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var expected = mapper.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var result = new TreeMap<String, List<Object>>();
    var registry = new BondRegistry();
    var transcript = new AgentTranscript(registry);
    var input = new AgentTranscript.Input("file", "x.txt");
    var session = new AgentTranscript.Session("a", "b", null, null, null, List.of());
    var reader =
        new AgentTranscript.Reader() {
          public String format() {
            return "a";
          }

          public String label() {
            return "file";
          }

          public boolean detect(AgentTranscript.Input x) {
            return x == input;
          }

          public AgentTranscript.Session read(AgentTranscript.Input x) {
            return x == input ? session : null;
          }
        };
    var transcriptRows = register(registry, transcript, reader);
    transcriptRows.add(transcript.canReadTranscript(input));
    transcriptRows.add(transcript.readTranscript(input) == session);
    result.put("agent-transcript", transcriptRows);
    var document = new DocumentText(registry);
    var file = new DocumentText.Input(new byte[] {(byte) 128}, "pass");
    var pages = new DocumentText.Options(3, true);
    var docs = register(registry, document, (x, o) -> null);
    document.setProvider(
        (x, o) ->
            new DocumentText.Result(
                x == file ? "input" : "other", List.of(), o == pages ? 3 : 0, false, 0, null));
    for (var extracted :
        List.of(document.extractDocumentText(file, pages), document.extractDocumentText(file))) {
      docs.add(extracted.text());
      docs.add(extracted.pageCount());
    }
    result.put("document-text", docs);
    var provenance = new TextProvenance(registry);
    var paragraph =
        new TextProvenance.Input(List.of("abc"), List.of(), new TextProvenance.Options(.5));
    var attribution = new TextProvenance.Attribution(List.of(), 1, 0, 0, List.of());
    var provenanceRows = register(registry, provenance, x -> x == paragraph ? attribution : null);
    provenanceRows.add(provenance.attributeText(paragraph) == attribution);
    result.put("text-provenance", provenanceRows);
    var screenshots = new Screenshots(registry);
    var source = new Screenshots.Source(null, "<div/>");
    var options = new Screenshots.Options(512, 512, null, null, null, null, null);
    var captures =
        register(
            registry,
            screenshots,
            (x, o) -> new byte[] {(byte) (x == source ? 1 : 0), (byte) (o == options ? 2 : 0)});
    for (var bytes : List.of(screenshots.capture(source, options), screenshots.capture(source)))
      captures.add(List.of(bytes[0], bytes[1]));
    result.put("screenshots", captures);
    var leadership = new InstanceLeadership(registry);
    var leader =
        new InstanceLeadership.Leader() {
          private InstanceLeadership.State state = InstanceLeadership.State.follower;
          private Runnable lost;

          public boolean isLeader() {
            return state == InstanceLeadership.State.leader;
          }

          public InstanceLeadership.State state() {
            return state;
          }

          public void acquire(InstanceLeadership.Options callbacks) {
            state = InstanceLeadership.State.leader;
            lost = callbacks.onLost();
            callbacks.onAcquired().run();
          }

          public void release() {
            state = InstanceLeadership.State.stopped;
            lost.run();
          }
        };
    var states = register(registry, leadership, leader);
    registry.unbond("instance-leadership");
    leadership.releaseLeadership();
    var callbacks =
        new InstanceLeadership.Options(() -> states.add("acquired"), () -> states.add("lost"));
    states.addAll(
        List.of(
            leadership.isLeader(),
            leadership.leadershipState(),
            attempt(() -> leadership.acquireLeadership(callbacks))));
    leadership.setProvider(leader);
    leadership.acquireLeadership(callbacks);
    states.addAll(List.of(leadership.isLeader(), leadership.leadershipState()));
    leadership.releaseLeadership();
    states.addAll(List.of(leadership.isLeader(), leadership.leadershipState()));
    result.put("instance-leadership", states);
    var activityRows = new ArrayList<Object>();
    var activity =
        new Activity(
            registry,
            (message, id, type, error) ->
                activityRows.addAll(List.of(message, id, type, error.getMessage())));
    var event =
        new Activity.Event(
            "a",
            Activity.Type.email,
            Activity.Status.captured,
            null,
            null,
            null,
            null,
            java.time.Instant.now().toString());
    activityRows.addAll(List.of(activity.hasSink(), activity.getSink().isEmpty()));
    activity.record(event);
    Activity.Sink sink = x -> activityRows.add(x == event);
    activity.setSink(sink);
    activityRows.addAll(List.of(activity.hasSink(), activity.getSink().orElseThrow() == sink));
    activity.record(event);
    activity.setSink(
        x -> {
          throw new IllegalStateException("offline");
        });
    activity.record(event);
    result.put("activity", activityRows);
    assertEquals(expected, mapper.valueToTree(result));
  }
}
