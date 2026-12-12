package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.*;
import java.util.function.BiPredicate;
import java.util.regex.*;

public final class WorkflowEngine {
  public interface Action {
    Object run(Map<String, Object> input) throws Exception;
  }

  public record Definition(String trigger, Map<String, Object> triggerInput, List<Step> steps) {}

  public sealed interface Step permits ActionStep, Condition, Delay, HttpStep, Prompt {
    String type();
  }

  public record ActionStep(String action, Map<String, Object> params, String output)
      implements Step {
    public String type() {
      return "action";
    }
  }

  public record Condition(String expression) implements Step {
    public String type() {
      return "condition";
    }
  }

  public record Delay(long ms) implements Step {
    public String type() {
      return "delay";
    }
  }

  public record HttpStep(
      String url,
      String method,
      Map<String, String> headers,
      Map<String, Object> params,
      Object body,
      String output)
      implements Step {
    public String type() {
      return "http";
    }
  }

  public record Prompt(String prompt, String output) implements Step {
    public String type() {
      return "ai_prompt";
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Trace(int index, String type, String outcome, String error) {}

  public record Run(boolean ok, Map<String, Object> context, List<Trace> trace) {}

  private final BondRegistry registry;
  private final Map<String, Action> defaultTriggers;
  private final Map<String, Action> defaultActions;
  private final BiPredicate<String, Map<String, Object>> defaultEvaluator;

  public WorkflowEngine(BondRegistry registry) {
    this(registry, Map.of(), Map.of(), WorkflowCondition::evaluate);
  }

  public WorkflowEngine(
      BondRegistry registry,
      Map<String, Action> triggers,
      Map<String, Action> actions,
      BiPredicate<String, Map<String, Object>> evaluator) {
    this.registry = registry;
    this.defaultTriggers = triggers == null ? Map.of() : Map.copyOf(triggers);
    this.defaultActions = actions == null ? Map.of() : Map.copyOf(actions);
    this.defaultEvaluator = evaluator == null ? WorkflowCondition::evaluate : evaluator;
  }

  public static WorkflowEngine createWorkflowEngine(
      BondRegistry registry,
      Map<String, Action> triggers,
      Map<String, Action> actions,
      BiPredicate<String, Map<String, Object>> evaluator) {
    return new WorkflowEngine(registry, triggers, actions, evaluator);
  }

  public Run execute(Definition def) {
    return execute(def, defaultTriggers, defaultActions, defaultEvaluator);
  }

  private static final Pattern TEMPLATE = Pattern.compile("\\$\\{\\$\\.([^}]+)}");

  private static String resolve(String text, Map<String, Object> ctx) {
    return TEMPLATE
        .matcher(text)
        .replaceAll(m -> Matcher.quoteReplacement(WorkflowCondition.template(ctx, m.group(1))));
  }

  private static Object resolveValue(Object value, Map<String, Object> ctx) {
    if (value instanceof String text) return resolve(text, ctx);
    if (value instanceof List<?> list) return list.stream().map(v -> resolveValue(v, ctx)).toList();
    if (value instanceof Map<?, ?> m) return resolveMap(m, ctx);
    return value;
  }

  private static Map<String, Object> resolveMap(Map<?, ?> m, Map<String, Object> ctx) {
    var out = new LinkedHashMap<String, Object>();
    if (m != null) m.forEach((k, v) -> out.put(k.toString(), resolveValue(v, ctx)));
    return out;
  }

  private static void set(Map<String, Object> ctx, String path, Object value) {
    if (path == null || path.isEmpty()) return;
    var parts = path.split("\\.", -1);
    for (int i = 0; i < parts.length - 1; i++) {
      var child = new LinkedHashMap<String, Object>();
      if (ctx.get(parts[i]) instanceof Map<?, ?> obj)
        obj.forEach((k, v) -> child.put(k.toString(), v));
      ctx.put(parts[i], child);
      ctx = child;
    }
    ctx.put(parts[parts.length - 1], value);
  }

  public Run execute(Definition def, Map<String, Action> triggers, Map<String, Action> actions) {
    return execute(def, triggers, actions, WorkflowCondition::evaluate);
  }

  public Run execute(
      Definition def,
      Map<String, Action> triggers,
      Map<String, Action> actions,
      BiPredicate<String, Map<String, Object>> evaluator) {
    var ctx = new LinkedHashMap<String, Object>();
    var trace = new ArrayList<Trace>();
    int index = -1;
    String type = "condition";
    try {
      var trigger = triggers.get(def.trigger);
      if (trigger == null) throw new IllegalArgumentException("Unknown trigger: " + def.trigger);
      if (def.triggerInput != null) ctx.putAll(def.triggerInput);
      if (trigger.run(ctx) instanceof Map<?, ?> extra)
        extra.forEach((k, v) -> ctx.put(k.toString(), v));
      for (Step step : def.steps) {
        index++;
        type = step.type();
        switch (step) {
          case Condition c -> {
            if (!evaluator.test(c.expression, ctx)) {
              trace.add(new Trace(index, type, "skipped", null));
              return new Run(true, ctx, trace);
            }
          }
          case Delay d -> Thread.sleep(Math.max(0, d.ms));
          case ActionStep a -> {
            var action = actions.get(a.action);
            if (action == null) throw new IllegalArgumentException("Unknown action: " + a.action);
            set(ctx, a.output, action.run(resolveMap(a.params, ctx)));
          }
          case Prompt p -> {
            var provider =
                new Ai(registry)
                    .getProvider()
                    .orElseThrow(
                        () ->
                            new IllegalStateException(
                                "No AI provider bonded — ai_prompt step requires one"));
            var answer = new StringBuilder();
            for (var event :
                provider.chat(
                    new Ai.Chat(
                        List.of(new Ai.Message("user", resolve(p.prompt, ctx))), null, null, null)))
              if (event instanceof Ai.Text text) answer.append(text.content());
            set(ctx, p.output, answer.toString());
          }
          case HttpStep h -> {
            var options = new LinkedHashMap<String, Object>();
            options.put("method", Objects.requireNonNullElse(h.method, "GET"));
            if (h.headers != null) options.put("headers", resolveMap(h.headers, ctx));
            if (h.params != null) options.put("params", resolveMap(h.params, ctx));
            if (h.body != null) options.put("body", resolveValue(h.body, ctx));
            var res = new Http(registry).request(resolve(h.url, ctx), options);
            var result = new LinkedHashMap<String, Object>();
            result.put("status", res.status());
            result.put("statusText", res.statusText());
            result.put("headers", res.headers());
            result.put("data", res.data());
            set(ctx, h.output, result);
          }
        }
        trace.add(new Trace(index, type, "executed", null));
      }
      return new Run(true, ctx, trace);
    } catch (Exception e) {
      if (e instanceof InterruptedException) Thread.currentThread().interrupt();
      trace.add(new Trace(index, type, "errored", Objects.toString(e.getMessage(), e.toString())));
      return new Run(false, ctx, trace);
    }
  }
}
