using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Tests;

public class RecordingProvider : DispatchProxy
{
  public Exception? Failure { get; set; }
  public string? Called { get; private set; }
  public object?[]? Arguments { get; private set; }
  public object? Result { get; set; }
  protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
  {
    if (Failure != null) throw Failure;
    Called = targetMethod!.Name;
    Arguments = args;
    var type = targetMethod.ReturnType;
    if (type == typeof(Task)) return Task.CompletedTask;
    if (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(Task<>))
      return typeof(Task).GetMethod(nameof(Task.FromResult))!.MakeGenericMethod(type.GenericTypeArguments).Invoke(null, [Result]);
    return Result;
  }
}

public sealed class DelegationTests
{
  private static object? Example(Type type, int index)
  {
    type = Nullable.GetUnderlyingType(type) ?? type;
    if (type == typeof(Task) || type == typeof(void)) return null;
    if (type == typeof(HttpMiddleware)) return new HttpMiddleware((context, next) => next(context));
    if (type == typeof(Func<Task>)) return new Func<Task>(() => Task.CompletedTask);
    if (type == typeof(Stream)) return new MemoryStream([1, 2, 3]);
    if (type == typeof(byte[][])) return new byte[][] { [1, 2], [4, 5] };
    if (type == typeof(TemplateHelper)) return new TemplateHelper(values => string.Join("-", values));
    if (type == typeof(TemplateOptions)) return new TemplateOptions(true);
    if (type == typeof(CompiledTemplate)) return new CompiledTemplate("id", "original", index);
    if (type == typeof(ScheduledTask)) return new ScheduledTask("task", 500, () => Task.CompletedTask);
    if (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(Task<>)) return Example(type.GenericTypeArguments[0], index);
    if (type == typeof(bool)) return true;
    if (type == typeof(double)) return 1.5 + index;
    if (type == typeof(string)) return "text-" + index;
    if (type == typeof(byte[])) return new byte[] { 1, 2, 3 };
    if (type == typeof(DateTimeOffset)) return DateTimeOffset.UnixEpoch;
    if (type == typeof(string[])) return new[] { "hello", "world" };
    if (type == typeof(JsonElement[])) return new[] { JsonSerializer.SerializeToElement(new { index }) };
    Assert.Equal(typeof(JsonElement), type);
    return JsonSerializer.SerializeToElement(new { index });
  }

  private static async Task<object?> Call(MethodInfo method, object facade, object?[] args)
  {
    var value = method.Invoke(facade, args);
    if (value is not Task task) return value;
    await task;
    return method.ReturnType.IsGenericType ? method.ReturnType.GetProperty("Result")!.GetValue(task) : null;
  }

  [Fact]
  public async Task EveryDelegatedExportMatchesPublishedCalls()
  {
    var requests = new Dictionary<string, List<object>>();
    var actual = new Dictionary<string, object>();
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var registry = services.GetRequiredService<Bonds>();
    foreach (var type in typeof(Bonds).Assembly.GetTypes())
    {
      var package = type.GetCustomAttribute<PublishedPackageAttribute>()?.Name;
      if (package is null) continue;
      var instance = services.GetRequiredService(type);
      var optional = type.GetMethod("GetOptionalProvider");
      var category = package["@molecule/api-".Length..];
      if (category is "calendar" or "kyc" or "scheduler")
      {
        Assert.NotNull(optional);
        Assert.Null(optional.Invoke(instance, null));
        registry.ValidateBonds();
      }
      else Assert.Throws<InvalidOperationException>(registry.ValidateBonds);
      var get = type.GetMethod("GetProvider")!;
      var set = type.GetMethod("SetProvider")!;
      var has = type.GetMethod("HasProvider")!;
      Assert.Equal(false, has.Invoke(instance, null));
      var missing = Assert.Throws<TargetInvocationException>(() => get.Invoke(instance, null)).InnerException!.Message;
      var provider = (RecordingProvider)DispatchProxy.Create(get.ReturnType, typeof(RecordingProvider));
      List<object> calls = [];
      var cases = requests[package] = [];
      foreach (var method in type.GetMethods())
      {
        var name = method.GetCustomAttribute<PublishedExportAttribute>()?.Name;
        if (name == null) continue;
        var parameters = method.GetParameters();
        foreach (var omit in parameters.Any(p => p.IsOptional) ? new[] { false, true } : new[] { false })
        {
          var args = parameters.Select((p, i) => omit && p.IsOptional ? null : Example(p.ParameterType, i)).ToArray();
          provider.Result = Example(method.ReturnType, 99);
          set.Invoke(instance, [provider]);
          Assert.Same(provider, get.Invoke(instance, null));
          if (optional != null) Assert.Same(provider, optional.Invoke(instance, null));
          Assert.Equal(true, has.Invoke(instance, null));
          var returned = await Call(method, instance, args);
          var target = provider.Called!;
          var invocation = args.ToArray();
          if (returned is HttpMiddleware middleware)
          {
            Assert.Same(provider.Result, middleware);
            var called = false;
            await middleware(new Microsoft.AspNetCore.Http.DefaultHttpContext(), _ => { called = true; return Task.CompletedTask; });
            Assert.True(called);
            provider.Result = returned = called;
          }
          if (instance is CronApi && name == "schedule")
          {
            var callback = Assert.IsType<Func<Task>>(args[2]);
            Assert.Same(callback, provider.Arguments![2]);
            await callback();
            args[2] = provider.Arguments[2] = "ran";
          }
          if (args.ElementAtOrDefault(1) is MemoryStream data)
          {
            Assert.Same(data, provider.Arguments![1]);
            args[1] = provider.Arguments[1] = Convert.ToBase64String(data.ToArray());
          }
          if (args.FirstOrDefault() is ScheduledTask scheduled) Assert.Same(scheduled, provider.Arguments![0]);
          if (args.LastOrDefault() is TemplateHelper helper)
          {
            Assert.Same(helper, provider.Arguments![1]);
            provider.Arguments[1] = helper("one", "two");
            args[1] = helper("one", "two");
          }
          calls.Add(new object?[] { char.ToLowerInvariant(target[0]) + target[1..], provider.Arguments, returned });
          cases.Add(new { name, args = omit ? args.TakeWhile(a => a != null).ToArray() : args, result = provider.Result });
          provider.Failure = new InvalidOperationException(name);
          var failure = await Assert.ThrowsAsync<TargetInvocationException>(() => Call(method, instance, invocation));
          Assert.Same(provider.Failure, failure.InnerException);
          provider.Failure = null;
          Assert.True(registry.Unbond(package["@molecule/api-".Length..]));
          Assert.Equal(false, has.Invoke(instance, null));
        }
      }
      registry.UnexpectBond(category);
      string? guard = null;
      if (instance is ExternalAuthApi external) guard = Assert.Throws<InvalidOperationException>(() => { _ = external.VerifyUserToken("example"); }).Message;
      actual[package] = new { missing, calls, guard };
    }
    Assert.Equal(42, requests.Count);
    var expected = JsonNode.Parse(await Published.Run("delegates.mjs", JsonSerializer.Serialize(requests)))!;
    foreach (var (name, observed) in actual)
      Assert.True(JsonNode.DeepEquals(expected[name], JsonSerializer.SerializeToNode(observed)), name);
  }
}
