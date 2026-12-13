using System.Text;
using System.Text.RegularExpressions;
using Molecule.Core;

namespace Molecule.Api;

public sealed class EnvironmentSecrets : ISecrets
{
  private readonly string[] layers;
  private readonly bool overwrite;
  private readonly SemaphoreSlim gate = new(1, 1);
  private Dictionary<string, string>? cache;
  public string Name => "env";
  public EnvironmentSecrets(string path = ".env", bool overwrite = false, string[]? layers = null)
  {
    this.layers = layers ?? [path];
    this.overwrite = overwrite;
  }
  public Task<bool> IsAvailable() => Task.FromResult(true);
  private static async Task<Dictionary<string, string>> Read(string path, CancellationToken cancel)
  {
    string content;
    try { content = await File.ReadAllTextAsync(path, cancel); }
    catch (FileNotFoundException) { return []; }
    catch (DirectoryNotFoundException) { return []; }
    Dictionary<string, string> values = [];
    foreach (var line in content.Split('\n'))
    {
      var text = line.Trim();
      var delimiter = text.IndexOf('=');
      if (delimiter < 1 || text.StartsWith('#')) continue;
      var key = text[..delimiter].Trim();
      var value = text[(delimiter + 1)..].Trim();
      var quoted = value.StartsWith('"');
      if (value.Length > 0 && value[0] is '"' or '\'' && value[^1] == value[0]) value = value.Length > 1 ? value[1..^1] : "";
      if (quoted) value = Regex.Replace(value, """\\([nrt"\\])""", m => m.Groups[1].Value switch { "n" => "\n", "r" => "\r", "t" => "\t", var c => c });
      values[key] = value;
    }
    return values;
  }
  private async Task<Dictionary<string, string>> Load(CancellationToken cancel)
  {
    await gate.WaitAsync(cancel);
    try
    {
      if (cache != null) return cache;
      Dictionary<string, string> result = [];
      foreach (var path in layers) foreach (var pair in await Read(path, cancel)) result[pair.Key] = pair.Value;
      return cache = result;
    }
    finally { gate.Release(); }
  }
  public async Task<string?> GetAsync(string name, CancellationToken cancel = default)
  {
    var current = Environment.GetEnvironmentVariable(name);
    if (!overwrite && current != null) return current;
    return (await Load(cancel)).GetValueOrDefault(name) ?? current;
  }
  public async Task<Dictionary<string, string?>> GetManyAsync(string[] keys, CancellationToken cancel = default)
  {
    var file = await Load(cancel);
    Dictionary<string, string?> result = [];
    foreach (var key in keys)
    {
      var value = Environment.GetEnvironmentVariable(key);
      result[key] = !overwrite && value != null ? value : file.GetValueOrDefault(key) ?? value;
    }
    return result;
  }
  public async Task SyncToEnv(string[] keys, CancellationToken cancel = default)
  {
    var file = await Load(cancel);
    foreach (var key in keys) if (file.TryGetValue(key, out var value) && (overwrite || Environment.GetEnvironmentVariable(key) == null)) Environment.SetEnvironmentVariable(key, value);
  }
  private static string Quote(string value)
  {
    if (!value.Any(c => char.IsWhiteSpace(c) || c is '"' or '\'' or '#' or '\\')) return value;
    return "\"" + value.Replace("\\", "\\\\").Replace("\n", "\\n").Replace("\r", "\\r").Replace("\t", "\\t").Replace("\"", "\\\"") + "\"";
  }
  public Task SetAsync(string key, string value, CancellationToken cancel = default) => Update(key, value, cancel);
  public Task DeleteAsync(string key, CancellationToken cancel = default) => Update(key, null, cancel);
  private async Task Update(string key, string? value, CancellationToken cancel)
  {
    if (!Regex.IsMatch(key, @"\A[A-Za-z_][A-Za-z0-9_]*\z")) throw new ArgumentException("Invalid environment variable name.");
    if (value?.Contains('\0') == true) throw new ArgumentException("Environment variables cannot contain NUL.");
    await gate.WaitAsync(cancel);
    try
    {
      var file = new FileInfo(layers[^1]);
      if (file.LinkTarget != null)
      {
        file = (FileInfo)file.ResolveLinkTarget(true)!;
        if (!file.Exists) throw new FileNotFoundException();
      }
      if (file.Exists && file.IsReadOnly) throw new UnauthorizedAccessException();
      var target = file.FullName;
      var current = await Read(target, cancel);
      if (value == null) current.Remove(key); else current[key] = value;
      var data = string.Join("\n", current.Select(p => p.Key + "=" + Quote(p.Value))) + "\n";
      var temp = target + "." + Guid.NewGuid() + ".tmp";
      var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
      if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
      await using (var stream = new FileStream(temp, options))
      {
        try { await stream.WriteAsync(Encoding.UTF8.GetBytes(data), cancel); }
        catch { await stream.DisposeAsync(); File.Delete(temp); throw; }
      }
      try { File.Move(temp, target, true); }
      finally { File.Delete(temp); }
      cache = null;
      Environment.SetEnvironmentVariable(key, value);
    }
    finally { gate.Release(); }
  }
}
