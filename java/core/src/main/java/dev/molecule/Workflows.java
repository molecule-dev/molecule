package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-workflow. */
public final class Workflows extends RequiredBond<Workflows.Provider> {
  public record WorkflowDefinition(
      String name, String initialState, Map<String, StateDefinition> states) {}

  public record StateDefinition(
      Map<String, TransitionDefinition> transitions,
      String onEnter,
      String onExit,
      @com.fasterxml.jackson.annotation.JsonProperty("final") Boolean terminal) {}

  public record TransitionDefinition(String target, String guard, String action) {}

  public record Workflow(
      String id,
      String name,
      String initialState,
      Map<String, StateDefinition> states,
      String createdAt,
      String updatedAt) {}

  public record WorkflowInstance(
      String id,
      String workflowId,
      String state,
      Map<String, Object> data,
      String createdAt,
      String updatedAt) {}

  public record WorkflowEvent(
      String id,
      String instanceId,
      String action,
      String fromState,
      String toState,
      Map<String, Object> data,
      String createdAt) {}

  public record WorkflowConfig(String tablePrefix, Map<String, Object> options) {}

  public interface Provider {
    String name();

    Workflow createWorkflow(WorkflowDefinition definition);

    Workflow getWorkflow(String workflowId);

    List<Workflow> listWorkflows();

    WorkflowInstance startInstance(String workflowId, Map<String, Object> data);

    WorkflowInstance getInstance(String instanceId);

    WorkflowInstance transition(String instanceId, String action, Map<String, Object> data);

    String getState(String instanceId);

    List<WorkflowEvent> getHistory(String instanceId);

    List<String> getAvailableActions(String instanceId);
  }

  public Workflows(BondRegistry registry) {
    super(
        registry,
        "workflow",
        Provider.class,
        "Workflow provider not configured. Bond one first using bond('workflow', provider).",
        true);
  }

  public Workflow createWorkflow(WorkflowDefinition definition) {
    return getProvider().createWorkflow(definition);
  }

  public Workflow getWorkflow(String workflowId) {
    return getProvider().getWorkflow(workflowId);
  }

  public List<Workflow> listWorkflows() {
    return getProvider().listWorkflows();
  }

  public WorkflowInstance startInstance(String workflowId, Map<String, Object> data) {
    return getProvider().startInstance(workflowId, data);
  }

  public WorkflowInstance getInstance(String instanceId) {
    return getProvider().getInstance(instanceId);
  }

  public WorkflowInstance transition(String instanceId, String action, Map<String, Object> data) {
    return getProvider().transition(instanceId, action, data);
  }

  public String getState(String instanceId) {
    return getProvider().getState(instanceId);
  }

  public List<WorkflowEvent> getHistory(String instanceId) {
    return getProvider().getHistory(instanceId);
  }

  public List<String> getAvailableActions(String instanceId) {
    return getProvider().getAvailableActions(instanceId);
  }
}
