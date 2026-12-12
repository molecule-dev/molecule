namespace Molecule.Core.Delegates;

[AttributeUsage(AttributeTargets.Class)]
public sealed class PublishedPackageAttribute(string name) : Attribute
{
  public string Name { get; } = name;
}

[AttributeUsage(AttributeTargets.Method)]
public sealed class PublishedExportAttribute(string name) : Attribute
{
  public string Name { get; } = name;
}

public abstract class ProviderFacade<T>(Bonds registry, string category, string error, bool required = true) where T : class
{
  private readonly ProviderAccess<T> access = new(registry, category, error, required: required);
  protected T? OptionalProvider() => access.GetProvider();
  public void SetProvider(T provider) => access.SetProvider(provider);
  public T GetProvider() => access.RequireProvider();
  public bool HasProvider() => access.HasProvider();
}

public sealed record ScheduledTask(string Name, double IntervalMs,
    [property: System.Text.Json.Serialization.JsonIgnore] Func<Task> Handler, bool? Enabled = null);
