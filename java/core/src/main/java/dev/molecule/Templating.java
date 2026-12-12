package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-templating. */
public final class Templating extends RequiredBond<Templating.Provider> {
  public record CompiledTemplate(String id, String source, Object compiled) {}

  public record RenderOptions(
      Boolean escape, Map<String, Helper> helpers, Map<String, String> partials) {}

  public record TemplateConfig(Boolean escape, String templateDir, String fileExtension) {}

  public interface Helper {
    String apply(Object... args);
  }

  public interface Provider {
    String render(String template, Map<String, Object> data, RenderOptions options);

    CompiledTemplate compile(String template);

    String renderCompiled(CompiledTemplate compiled, Map<String, Object> data);

    void registerHelper(String name, Helper fn);

    void registerPartial(String name, String template);
  }

  public Templating(BondRegistry registry) {
    super(
        registry,
        "templating",
        Provider.class,
        "Template provider not configured. Call setProvider() first.",
        true);
  }

  public String render(String template, Map<String, Object> data, RenderOptions options) {
    return getProvider().render(template, data, options);
  }

  public CompiledTemplate compile(String template) {
    return getProvider().compile(template);
  }

  public String renderCompiled(CompiledTemplate compiled, Map<String, Object> data) {
    return getProvider().renderCompiled(compiled, data);
  }

  public void registerHelper(String name, Helper fn) {
    getProvider().registerHelper(name, fn);
  }

  public void registerPartial(String name, String template) {
    getProvider().registerPartial(name, template);
  }
}
