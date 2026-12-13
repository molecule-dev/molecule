using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;

namespace Molecule.Core;

// ============================================================================
// Core Code Sandbox Contracts (@molecule/api-code-sandbox 1.10.0)
// ============================================================================

public sealed record SandboxResources(
  double? Cpu = null,
  string? CpuKind = null,
  int? MemoryMB = null,
  int? DiskMB = null,
  int? PidsLimit = null);

public sealed record SandboxConfig(
  string ProjectId,
  string? Region = null,
  string? Image = null,
  IReadOnlyDictionary<string, string>? Env = null,
  string? VolumeName = null,
  string? VolumeMountPath = null,
  string? TemplateId = null,
  IReadOnlyList<int>? PublishPorts = null,
  IReadOnlyDictionary<string, string>? Labels = null,
  IReadOnlyList<string>? Command = null,
  string? RestartPolicy = null,
  IReadOnlyDictionary<string, string>? SelfDeliveredEnv = null,
  string? IdleAction = null,
  SandboxResources? Resources = null);

public sealed record SandboxExecResult(
  string Stdout,
  string Stderr,
  int ExitCode);

public sealed record SandboxExecOptions(
  string? Cwd = null,
  int? Timeout = null,
  IReadOnlyDictionary<string, string>? Env = null);

public sealed record SandboxPtySize(int Cols, int Rows);

public sealed record SandboxSpawnOptions(
  string? Cwd = null,
  int? Timeout = null,
  IReadOnlyDictionary<string, string>? Env = null,
  SandboxPtySize? Pty = null);

public interface ISandboxSpawnHandle
{
  void Write(string data);
  void OnStdout(Action<string> cb);
  void OnStderr(Action<string> cb);
  void OnClose(Action cb);
  void Kill();
  bool SupportsResize => false;
  void Resize(SandboxPtySize size) { }
}

public sealed record SandboxDirEntry(
  string Name,
  string Type,
  long? Size = null,
  string? SymlinkTarget = null);

public sealed record HibernationOutcome(
  bool ProcessesPreserved,
  string Mechanism,
  string? Detail = null);

public sealed record SandboxArchiveExportOptions(
  long MaxBytes,
  int TimeoutMs,
  long? MaxArchiveBytes = null);

public sealed class SandboxArchiveDownload(
  string url,
  long expiresAt,
  Func<Task> disposeAsync) : IAsyncDisposable
{
  public string Url { get; } = url;
  public long ExpiresAt { get; } = expiresAt;
  public Task DisposeAsyncCore() => disposeAsync();
  public async ValueTask DisposeAsync() => await disposeAsync();
}

public sealed record SandboxDirectTransferOptions(
  long MaxBytes,
  int TimeoutMs,
  long? MaxArchiveBytes = null,
  CancellationToken Signal = default,
  string? AfterExtract = null);

public sealed record EgressVerdict(
  string State,
  string Detail,
  string? Remediation = null);

public sealed record SandboxTemplate(
  string Id,
  string Ref,
  string CreatedAt,
  long? SizeBytes,
  bool InUse,
  string? Label = null);

public sealed record CommitTemplateOptions(
  string SandboxId,
  string TemplateId,
  IReadOnlyList<string>? CapturePaths = null,
  string? Label = null);

public sealed record ListTemplatesOptions(string? IdPrefix = null);

public sealed record SandboxPortMapping(int SandboxPort, string Host, int Port);

public sealed record SandboxDescriptor(
  string Id,
  string? ProjectId,
  string Status,
  IReadOnlyDictionary<string, string> Labels,
  string? CreatedAt,
  string? StartedAt,
  string? TemplateRef,
  string? VolumeName,
  IReadOnlyList<SandboxPortMapping> Ports);

public sealed record SandboxQuery(
  IReadOnlyDictionary<string, string>? Labels = null,
  IReadOnlyList<string>? Statuses = null,
  string? ProjectId = null);

public sealed record SandboxVolumeInfo(
  string Name,
  bool Attached,
  string? CreatedAt,
  long? SizeBytes);

public sealed record ListVolumesOptions(
  string? NamePrefix = null,
  bool? Attached = null);

public sealed record SandboxCapacityHeadroom(
  long? DiskBytes = null,
  long? Inodes = null,
  long? MemoryBytes = null);

public sealed record SandboxCapacity(
  bool? Admits,
  string Detail,
  SandboxCapacityHeadroom Headroom);

public sealed record ProductionHostingCapabilities(
  bool LongLived,
  bool Routable);

public sealed record SandboxActivateOptions(
  IReadOnlyList<string> Command,
  string IdleAction);

public interface IPassiveSandboxReader
{
  Func<string, CancellationToken, Task<byte[]>>? ReadFileBytesAsync => null;
  Func<string, CancellationToken, Task<IAsyncEnumerable<byte[]>>>? ExportFilesAsync => null;
}

public sealed class PassiveSandboxReader(
  Func<string, CancellationToken, Task<byte[]>>? readFileBytesAsync = null,
  Func<string, CancellationToken, Task<IAsyncEnumerable<byte[]>>>? exportFilesAsync = null) : IPassiveSandboxReader
{
  public Func<string, CancellationToken, Task<byte[]>>? ReadFileBytesAsync { get; } = readFileBytesAsync;
  public Func<string, CancellationToken, Task<IAsyncEnumerable<byte[]>>>? ExportFilesAsync { get; } = exportFilesAsync;
}

public interface ICodeSandbox
{
  string Id { get; }
  string Status { get; }
  string PreviewUrl { get; }

  Task StartAsync(CancellationToken cancel = default);
  Task StopAsync(CancellationToken cancel = default);
  Task SleepAsync(CancellationToken cancel = default);
  Task WakeAsync(CancellationToken cancel = default);

  Task<SandboxExecResult> ExecAsync(string command, SandboxExecOptions? opts = null, CancellationToken cancel = default);
  Task<string> ReadFileAsync(string path, CancellationToken cancel = default);
  Task WriteFileAsync(string path, string content, CancellationToken cancel = default);
  Task<IReadOnlyList<SandboxDirEntry>> ReadDirAsync(string path, CancellationToken cancel = default);
  Task DeleteFileAsync(string path, CancellationToken cancel = default);
  string GetPreviewUrl(int? port = null);
  Action OnFileChange(Action<FileChangeEvent> cb);
}

public interface ISpawnCapableSandbox : ICodeSandbox
{
  Task<ISandboxSpawnHandle> SpawnAsync(string command, SandboxSpawnOptions? opts = null, CancellationToken cancel = default);
}

public interface IBinaryFileSandbox : ICodeSandbox
{
  Task<byte[]> ReadFileBytesAsync(string path, CancellationToken cancel = default);
  Task WriteFileBytesAsync(string path, byte[] data, CancellationToken cancel = default);
}

public interface IHibernatableSandbox : ICodeSandbox
{
  Task<HibernationOutcome> HibernateAsync(CancellationToken cancel = default);
  Task<HibernationOutcome> ResumeAsync(CancellationToken cancel = default);
}

public interface IResourceAdjustableSandbox : ICodeSandbox
{
  Task SetResourcesAsync(SandboxResources resources, CancellationToken cancel = default);
}

public interface IIdleActionSandbox : ICodeSandbox
{
  Task SetIdleActionAsync(string action, CancellationToken cancel = default);
}

public interface IArchiveExportSandbox : ICodeSandbox
{
  Task<IAsyncEnumerable<byte[]>> ExportFilesAsync(string path, CancellationToken cancel = default);
}

public interface IArchiveImportSandbox : ICodeSandbox
{
  Task ImportFilesAsync(string path, IAsyncEnumerable<byte[]> archive, CancellationToken cancel = default);
}

public interface IExpiringArchiveExportSandbox : ICodeSandbox
{
  Task<SandboxArchiveDownload> ExportArchiveAsync(string path, SandboxArchiveExportOptions options, CancellationToken cancel = default);
}

public interface IDirectImportSandbox : ICodeSandbox
{
  Task<bool> ImportFilesFromAsync(string path, ICodeSandbox source, string sourcePath, SandboxDirectTransferOptions options, CancellationToken cancel = default);
}

public interface INetworkPolicySandbox : ICodeSandbox
{
  Task ApplyNetworkAsync(IReadOnlyList<string> allowOut, bool open = false, CancellationToken cancel = default);
}

public interface IKeepAliveSandbox : ICodeSandbox
{
  Task KeepAliveAsync(int ms, CancellationToken cancel = default);
}

public interface ICodeSandboxProvider
{
  string Name { get; }
  ProductionHostingCapabilities? HostingCapabilities => null;
  string? DefaultIdleAction => null;

  Task<ICodeSandbox> CreateAsync(SandboxConfig config, CancellationToken cancel = default);
  Task<ICodeSandbox?> GetAsync(string id, CancellationToken cancel = default);
  Task<IReadOnlyList<ICodeSandbox>> ListAsync(string userId, CancellationToken cancel = default);
  Task DestroyAsync(string id, CancellationToken cancel = default);
}

public interface IVolumeSandboxProvider : ICodeSandboxProvider
{
  Task CreateVolumeAsync(string name, CancellationToken cancel = default);
  Task RemoveVolumeAsync(string name, CancellationToken cancel = default);
  Task<bool> VolumeExistsAsync(string name, CancellationToken cancel = default);
  Task<IReadOnlyList<SandboxVolumeInfo>> ListVolumesAsync(ListVolumesOptions? options = null, CancellationToken cancel = default);
}

public interface ITemplateSandboxProvider : ICodeSandboxProvider
{
  Task<SandboxTemplate> CommitTemplateAsync(CommitTemplateOptions options, CancellationToken cancel = default);
  Task<SandboxTemplate?> GetTemplateAsync(string templateId, CancellationToken cancel = default);
  Task<IReadOnlyList<SandboxTemplate>> ListTemplatesAsync(ListTemplatesOptions? options = null, CancellationToken cancel = default);
  Task RemoveTemplateAsync(string templateId, CancellationToken cancel = default);
}

public interface ITemplateRegistrySandboxProvider : ITemplateSandboxProvider
{
  Task PublishTemplateAsync(string templateId, CancellationToken cancel = default);
  Task<SandboxTemplate?> FetchTemplateAsync(string templateId, CancellationToken cancel = default);
}

public interface IDescribableSandboxProvider : ICodeSandboxProvider
{
  Task<SandboxDescriptor?> DescribeAsync(string id, CancellationToken cancel = default);
}

public interface IFindableSandboxProvider : ICodeSandboxProvider
{
  Task<IReadOnlyList<SandboxDescriptor>> FindAsync(SandboxQuery? query = null, CancellationToken cancel = default);
}

public interface ICapacitySandboxProvider : ICodeSandboxProvider
{
  Task<SandboxCapacity> CapacityAsync(CancellationToken cancel = default);
}

public interface IEgressVerifiableSandboxProvider : ICodeSandboxProvider
{
  Task<EgressVerdict> VerifyEgressAsync(CancellationToken cancel = default);
}

public interface IPassiveReadSandboxProvider : ICodeSandboxProvider
{
  Task<IPassiveSandboxReader?> ReadOnlyAsync(string id, CancellationToken cancel = default);
}

public interface IActivatableSandboxProvider : ICodeSandboxProvider
{
  Task ActivateAsync(string id, SandboxActivateOptions options, CancellationToken cancel = default);
}

// ============================================================================
// Shared Internal Helpers
// ============================================================================

internal static class CodeSandboxSupport
{
  internal static readonly JsonSerializerOptions CompactJson = new() { WriteIndented = false };
  private static readonly Regex StrictIpv4 = new(@"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$", RegexOptions.CultureInvariant);

  internal static Func<string, string?> EnvLookup(IConfiguration? configuration, Func<string, string?>? env)
  {
    if (env is not null) return env;
    if (configuration is not null) return key => configuration[key] ?? Environment.GetEnvironmentVariable(key);
    return Environment.GetEnvironmentVariable;
  }

  internal static string Translate(
    ITranslator? translator,
    string key,
    IReadOnlyDictionary<string, string>? values,
    string defaultValue)
  {
    if (translator is not null)
    {
      return translator.T(key, values, defaultValue);
    }
    var result = defaultValue;
    if (values is not null)
    {
      foreach (var (k, v) in values)
      {
        result = result.Replace("{{" + k + "}}", v, StringComparison.Ordinal);
      }
    }
    return result;
  }

  internal static string ShellQuote(string value) =>
    "'" + value.Replace("'", "'\\''", StringComparison.Ordinal) + "'";

  internal static bool IsStrictIpv4(string? value)
  {
    if (string.IsNullOrEmpty(value)) return false;
    var match = StrictIpv4.Match(value);
    if (!match.Success) return false;
    for (var i = 1; i <= 4; i++)
    {
      var seg = match.Groups[i].Value;
      if (seg.Length > 1 && seg[0] == '0') return false;
      if (!int.TryParse(seg, NumberStyles.None, CultureInfo.InvariantCulture, out var octet) || octet < 0 || octet > 255)
        return false;
    }
    return true;
  }

  internal static bool IsStrictIp(string? value)
  {
    if (string.IsNullOrEmpty(value)) return false;
    if (IsStrictIpv4(value)) return true;
    if (!value.Contains(':', StringComparison.Ordinal)) return false;
    return IPAddress.TryParse(value, out var addr) && addr.AddressFamily == AddressFamily.InterNetworkV6;
  }

  internal static List<SandboxDirEntry> ParseLsLaOutput(string stdout, bool includeSizeForDirs)
  {
    var entries = new List<SandboxDirEntry>();
    foreach (var rawLine in stdout.Trim().Split('\n', StringSplitOptions.RemoveEmptyEntries))
    {
      if (Regex.IsMatch(rawLine, @"^total\s")) continue;
      var parts = Regex.Split(rawLine.Trim(), @"\s+");
      if (parts.Length < 7) continue;
      var rawName = string.Join(" ", parts.Skip(6));
      var isDir = rawLine.StartsWith('d');
      var isSymlink = rawLine.StartsWith('l');
      var arrowIdx = rawName.IndexOf(" -> ", StringComparison.Ordinal);
      var name = isSymlink && arrowIdx != -1 ? rawName[..arrowIdx] : rawName;
      if (name is "." or ".." or "") continue;
      var symlinkTarget = isSymlink && arrowIdx != -1 ? rawName[(arrowIdx + 4)..] : null;
      var hasSize = long.TryParse(parts[4], NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedSize);
      long? size = isDir && !includeSizeForDirs ? null : (hasSize ? parsedSize : null);
      entries.Add(new SandboxDirEntry(
        Name: name,
        Type: isDir ? "directory" : "file",
        Size: size,
        SymlinkTarget: symlinkTarget));
    }
    return entries;
  }

  internal static string? ReadJsonString(JsonNode? node) =>
    node?.GetValueKind() == JsonValueKind.String ? node.GetValue<string>() : null;

  internal static long? ReadJsonInt64(JsonNode? node)
  {
    if (node is null || node.GetValueKind() != JsonValueKind.Number) return null;
    try { return node.GetValue<long>(); }
    catch { return null; }
  }

  internal static int? ReadJsonInt32(JsonNode? node)
  {
    if (node is null || node.GetValueKind() != JsonValueKind.Number) return null;
    try { return node.GetValue<int>(); }
    catch { return null; }
  }

  internal static bool? ReadJsonBool(JsonNode? node) =>
    node?.GetValueKind() switch
    {
      JsonValueKind.True => true,
      JsonValueKind.False => false,
      _ => null
    };

  internal static Dictionary<string, string> ReadStringMap(JsonNode? node)
  {
    var dict = new Dictionary<string, string>(StringComparer.Ordinal);
    if (node is not JsonObject obj) return dict;
    foreach (var (k, v) in obj)
    {
      if (v is not null) dict[k] = v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : v.ToJsonString();
    }
    return dict;
  }

  internal static async IAsyncEnumerable<byte[]> SingleChunkAsync(byte[] bytes, [EnumeratorCancellation] CancellationToken cancel = default)
  {
    await Task.CompletedTask;
    cancel.ThrowIfCancellationRequested();
    yield return bytes;
  }
}

// ============================================================================
// 1. Docker Code Sandbox Provider (@molecule/api-code-sandbox-docker 1.3.3)
// ============================================================================

public sealed record DockerCodeSandboxConfig(
  string? SocketPath = null,
  string? Host = null,
  int? Port = null,
  string? BaseImage = null,
  double? DefaultCpu = null,
  int? DefaultMemoryMB = null,
  string? Network = null,
  string? LabelPrefix = null,
  string? PreviewUrlTemplate = null,
  string? PublishHostIp = null,
  string? TemplateRepository = null,
  string? TemplateRegistry = null,
  string? TemplateRegistryAuth = null);

public sealed record DockerFilesystemStats(long Bsize, long Bavail, long Ffree);

public sealed record DockerEndpoint(string? SocketPath = null, string? Host = null, int Port = 2375)
{
  public bool IsSocket => SocketPath is not null;
  public bool IsTcp => Host is not null;
}

public sealed record DockerResolvedEndpoint(DockerEndpoint Endpoint, bool FromDockerHostEnv);

public interface IDockerUpgradeStream : IDisposable
{
  bool IsClosed { get; }
  void Write(string data);
  Task<int> ReadAsync(byte[] buffer, CancellationToken cancel = default);
  void Destroy();
}

internal sealed class SocketDockerUpgradeStream : IDockerUpgradeStream
{
  private readonly Stream stream;
  private readonly byte[] initialHead;
  private int headOffset;
  private volatile bool closed;

  public SocketDockerUpgradeStream(Stream stream, byte[] initialHead)
  {
    this.stream = stream;
    this.initialHead = initialHead;
  }

  public bool IsClosed => closed;

  public void Write(string data)
  {
    if (closed) return;
    try
    {
      var bytes = Encoding.UTF8.GetBytes(data);
      stream.Write(bytes, 0, bytes.Length);
      stream.Flush();
    }
    catch
    {
      closed = true;
    }
  }

  public async Task<int> ReadAsync(byte[] buffer, CancellationToken cancel = default)
  {
    if (headOffset < initialHead.Length)
    {
      var count = Math.Min(buffer.Length, initialHead.Length - headOffset);
      Buffer.BlockCopy(initialHead, headOffset, buffer, 0, count);
      headOffset += count;
      return count;
    }
    return await stream.ReadAsync(buffer, cancel);
  }

  public void Destroy()
  {
    if (closed) return;
    closed = true;
    try { stream.Dispose(); }
    catch { /* best-effort teardown */ }
  }

  public void Dispose() => Destroy();
}

public sealed class DockerCodeSandboxTransport
{
  public Func<string, string, JsonNode?, int, IReadOnlyDictionary<string, string>?, CancellationToken, Task<JsonNode?>>? RequestAsync { get; init; }
  public Func<string, string, JsonNode?, CancellationToken, Task<byte[]>>? RawAsync { get; init; }
  public Func<string, int, CancellationToken, Task<IAsyncEnumerable<byte[]>>>? DownloadAsync { get; init; }
  public Func<string, IAsyncEnumerable<byte[]>, int, CancellationToken, Task>? UploadAsync { get; init; }
  public Func<string, bool, CancellationToken, Task<IDockerUpgradeStream>>? ExecUpgradeAsync { get; init; }
  public Func<string, CancellationToken, Task<DockerFilesystemStats>>? StatFsAsync { get; init; }
  public Func<CancellationToken, Task<long?>>? AvailableMemoryBytesAsync { get; init; }
  public Func<int, CancellationToken, Task>? SleepAsync { get; init; }
}

public sealed class DockerMuxParser
{
  public const int MaxMuxFrameSize = 50 * 1024 * 1024;
  private byte[] buffer = [];
  private Action<string>? stdoutCb;
  private Action<string>? stderrCb;

  public void OnStdout(Action<string> cb) => stdoutCb = cb;
  public void OnStderr(Action<string> cb) => stderrCb = cb;
  public void Clear() => buffer = [];

  public void Feed(ReadOnlySpan<byte> chunk)
  {
    if (chunk.Length == 0) return;
    var combined = new byte[buffer.Length + chunk.Length];
    Buffer.BlockCopy(buffer, 0, combined, 0, buffer.Length);
    chunk.CopyTo(combined.AsSpan(buffer.Length));
    buffer = combined;

    var offset = 0;
    while (buffer.Length - offset >= 8)
    {
      var streamType = buffer[offset];
      var frameSize = BinaryPrimitives.ReadUInt32BigEndian(buffer.AsSpan(offset + 4, 4));
      if (frameSize > MaxMuxFrameSize)
      {
        buffer = [];
        throw new InvalidOperationException($"Docker stream frame size {frameSize} exceeds {MaxMuxFrameSize} byte limit");
      }
      if (buffer.Length - offset < 8 + (int)frameSize) break;
      var payload = Encoding.UTF8.GetString(buffer, offset + 8, (int)frameSize);
      offset += 8 + (int)frameSize;
      if (streamType == 1) stdoutCb?.Invoke(payload);
      else if (streamType == 2) stderrCb?.Invoke(payload);
    }

    if (offset > 0)
    {
      buffer = offset == buffer.Length ? [] : buffer[offset..];
    }
  }
}

public sealed class DockerCodeSandboxProvider :
  ICodeSandboxProvider,
  IVolumeSandboxProvider,
  ITemplateRegistrySandboxProvider,
  IDescribableSandboxProvider,
  IFindableSandboxProvider,
  ICapacitySandboxProvider,
  IEgressVerifiableSandboxProvider,
  IPassiveReadSandboxProvider,
  IAgentSandboxProvider
{
  public const string DefaultImage = "node:22-slim";
  public const string DefaultLabelPrefix = "molecule-sandbox";
  public const string DefaultSandboxNetwork = "molecule-sandbox";
  public const int DefaultDockerTcpPort = 2375;
  public const string DefaultTemplateRepository = "molecule-sandbox-template";
  public const int DefaultPidsLimit = 512;
  private const string NeverStarted = "0001-01-01T00:00:00Z";
  private const int TransferTimeoutMs = 600_000;
  private const int CommitTimeoutMs = 300_000;
  private const int RegistryTimeoutMs = 300_000;
  private const int MaxRawResponseBytes = 50 * 1024 * 1024;
  private const int EgressExitBlocked = 0;
  private const int EgressExitOpen = 9;
  private const int EgressExitListenerAccepted = 10;
  private const int EgressExitListenerIdle = 11;
  private const string EgressListenerReadyMarker = "MOL_LISTENER_READY";
  private const string EgressProbeNamePrefix = "mol-egress-probe-";
  private const int HostProbePortMin = 41_000;
  private const int HostProbePortMax = 45_000;
  private const string EgressRemediation =
    "Apply the host default-deny for the sandbox subnet (scripts/provision-egress-firewall.sh), then re-check.";

  private static readonly int[] DefaultPublishPorts = [4000, 5173];
  private static readonly string EmptyRegistryAuth = Convert.ToBase64String(Encoding.UTF8.GetBytes("{}"));
  private static readonly Regex ContainerIdShape = new(@"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$", RegexOptions.CultureInvariant);
  private static readonly Regex ValidTemplateId = new(@"^[A-Za-z0-9_][A-Za-z0-9._-]{0,110}$", RegexOptions.CultureInvariant);
  private static readonly Regex ValidCapturePath = new(@"^/[^\0'""`$\\\n]*$", RegexOptions.CultureInvariant);
  private static readonly Regex TransientErrorPattern = new(
    @"Docker API timeout|ECONNRESET|EPIPE|socket hang ?up|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex CheckpointUnsupportedPattern = new(
    @"\b501\b|not implemented|not supported|checkpoint.*disabled|experimental",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex LegacyDescribe404Pattern = new(
    @"^Docker API(?: GET [^\s:]+)?: 404\b",
    RegexOptions.CultureInvariant);
  private static readonly Regex Template404Pattern = new(
    @"\b404\b|no such image",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex Registry404Pattern = new(
    @"manifest unknown|not found|\b404\b",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex DockerHostTcpPattern = new(
    @"^(?:tcp|http)://([^/:]+)(?::(\d+))?",
    RegexOptions.CultureInvariant);
  private static readonly Regex ProbeTargetEntryPattern = new(
    @"^\s*(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})\s*$",
    RegexOptions.CultureInvariant);

  private readonly DockerEndpoint endpoint;
  private readonly bool endpointFromDockerHostEnv;
  private readonly string baseImage;
  private readonly string labelPrefix;
  private readonly string previewUrlTemplate;
  private readonly double defaultCpu;
  private readonly int defaultMemoryMB;
  private readonly string? configNetwork;
  private readonly string? configPublishHostIp;
  private readonly string? configTemplateRepository;
  private readonly string? configTemplateRegistry;
  private readonly string? configTemplateRegistryAuth;
  private readonly Func<string, string?> env;
  private readonly ILogSink? logger;
  private readonly ITranslator? translator;
  private readonly DockerCodeSandboxTransport? customTransport;
  private readonly Lazy<HttpClient> httpClient;
  private readonly Func<int, CancellationToken, Task> sleepAsync;

  private bool networkEnsured;
  private bool checkpointsSupported = true;
  private bool endpointSafetyChecked;
  private bool plainTcpOverrideWarned;
  private bool publicBindOverrideWarned;

  public string Name => "docker";
  public ProductionHostingCapabilities HostingCapabilities { get; } = new(LongLived: true, Routable: true);

  public DockerCodeSandboxProvider(
    DockerCodeSandboxConfig? config = null,
    IConfiguration? configuration = null,
    Func<string, string?>? env = null,
    ILogSink? logger = null,
    ITranslator? translator = null,
    DockerCodeSandboxTransport? transport = null)
  {
    var cfg = config ?? new DockerCodeSandboxConfig();
    this.env = CodeSandboxSupport.EnvLookup(configuration, env);
    this.logger = logger;
    this.translator = translator;
    customTransport = transport;
    sleepAsync = transport?.SleepAsync ?? ((ms, ct) => Task.Delay(ms, ct));

    var resolved = ResolveDockerEndpoint(cfg, this.env);
    endpoint = resolved.Endpoint;
    endpointFromDockerHostEnv = resolved.FromDockerHostEnv;
    baseImage = cfg.BaseImage ?? DefaultImage;
    labelPrefix = cfg.LabelPrefix ?? DefaultLabelPrefix;
    previewUrlTemplate = cfg.PreviewUrlTemplate ?? "http://localhost:{port}";
    defaultCpu = cfg.DefaultCpu ?? 1;
    defaultMemoryMB = cfg.DefaultMemoryMB ?? 1024;
    configNetwork = cfg.Network;
    configPublishHostIp = cfg.PublishHostIp;
    configTemplateRepository = cfg.TemplateRepository;
    configTemplateRegistry = cfg.TemplateRegistry;
    configTemplateRegistryAuth = cfg.TemplateRegistryAuth;

    httpClient = new Lazy<HttpClient>(() => CreateHttpClient(endpoint));
  }

  public static DockerEndpoint? ParseDockerHost(string? value)
  {
    var raw = value?.Trim();
    if (string.IsNullOrEmpty(raw)) return null;
    if (raw.StartsWith("unix://", StringComparison.Ordinal))
    {
      var path = raw["unix://".Length..];
      return new DockerEndpoint(SocketPath: string.IsNullOrEmpty(path) ? "/var/run/docker.sock" : path);
    }
    var match = DockerHostTcpPattern.Match(raw);
    if (match.Success)
    {
      var port = match.Groups[2].Success && int.TryParse(match.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed)
        ? parsed
        : DefaultDockerTcpPort;
      return new DockerEndpoint(Host: match.Groups[1].Value, Port: port);
    }
    return null;
  }

  public static DockerResolvedEndpoint ResolveDockerEndpoint(
    DockerCodeSandboxConfig config,
    Func<string, string?>? envLookup = null)
  {
    var lookup = envLookup ?? Environment.GetEnvironmentVariable;
    if (config.Host is not null || config.Port is not null)
    {
      return new DockerResolvedEndpoint(
        new DockerEndpoint(Host: config.Host ?? "127.0.0.1", Port: config.Port ?? DefaultDockerTcpPort),
        FromDockerHostEnv: false);
    }
    if (config.SocketPath is not null)
    {
      return new DockerResolvedEndpoint(
        new DockerEndpoint(SocketPath: config.SocketPath),
        FromDockerHostEnv: false);
    }
    var fromEnv = ParseDockerHost(lookup("DOCKER_HOST"));
    if (fromEnv is not null)
    {
      return new DockerResolvedEndpoint(fromEnv, FromDockerHostEnv: true);
    }
    return new DockerResolvedEndpoint(
      new DockerEndpoint(SocketPath: lookup("DOCKER_SOCKET_PATH") ?? "/var/run/docker.sock"),
      FromDockerHostEnv: false);
  }

  public static int[] ResolvePublishPorts(IReadOnlyList<int>? ports)
  {
    if (ports is null || ports.Count == 0) return [.. DefaultPublishPorts];
    var seen = new HashSet<int>();
    var result = new List<int>();
    foreach (var port in ports)
    {
      if (port < 1 || port > 65_535)
        throw new ArgumentException($"Invalid publish port {port}: must be an integer in 1-65535");
      if (seen.Add(port)) result.Add(port);
    }
    return [.. result];
  }

  public static string CheckpointName(string containerId) =>
    $"mol-hibernate-{(containerId.Length > 12 ? containerId[..12] : containerId)}";

  public static void AssertTemplateId(string templateId)
  {
    if (!ValidTemplateId.IsMatch(templateId))
    {
      var preview = templateId.Length > 32 ? templateId[..32] : templateId;
      throw new ArgumentException(
        $"Invalid template id {JsonSerializer.Serialize(preview)}: must match /^{ValidTemplateId.ToString().TrimStart('^').TrimEnd('$')}$/ so it can be used verbatim as a Docker tag. " +
        "Ids are rejected rather than sanitized, because sanitizing would let two distinct ids collide onto one template.");
    }
  }

  public static void AssertNoStreamError(string? response, string operation)
  {
    if (string.IsNullOrEmpty(response)) return;
    foreach (var line in response.Split('\n'))
    {
      var trimmed = line.Trim();
      if (!trimmed.StartsWith('{')) continue;
      JsonObject? parsed;
      try { parsed = JsonNode.Parse(trimmed) as JsonObject; }
      catch (JsonException) { continue; }
      if (parsed is null) continue;
      var detailMsg = (parsed["errorDetail"] as JsonObject)?["message"];
      var msgNode = detailMsg ?? parsed["error"];
      if (msgNode is null) continue;
      var msg = msgNode.GetValueKind() == JsonValueKind.String ? msgNode.GetValue<string>() : msgNode.ToJsonString();
      if (!string.IsNullOrEmpty(msg))
      {
        throw new InvalidOperationException($"Docker {operation} failed: {msg}");
      }
    }
  }

  public static string BuildEgressProbeScript(IReadOnlyList<(string Host, int Port)> targets, int timeoutMs)
  {
    var arr = new JsonArray();
    foreach (var (host, port) in targets)
      arr.Add(new JsonObject { ["host"] = host, ["port"] = port });
    return
      $"const net=require('net');const ts={arr.ToJsonString(CodeSandboxSupport.CompactJson)};let open=0,left=ts.length;" +
      $"const done=()=>{{if(--left===0)process.exit(open>0?{EgressExitOpen}:{EgressExitBlocked})}};" +
      "for(const t of ts){const s=net.connect({host:t.host,port:t.port});" +
      $"s.setTimeout({timeoutMs});" +
      "s.on('connect',()=>{open++;s.destroy();done()});" +
      "s.on('timeout',()=>{s.destroy();done()});" +
      "s.on('error',()=>done())}";
  }

  public static string BuildEgressListenerScript(int port, int timeoutMs) =>
    "const net=require('net');" +
    "let settled=false;" +
    "const exit=(c)=>{if(settled)return;settled=true;process.exit(c);};" +
    $"const s=net.createServer((c)=>{{c.destroy();exit({EgressExitListenerAccepted});}});" +
    "s.on('error',()=>exit(40));" +
    $"s.listen({port},'0.0.0.0',()=>{{console.log('{EgressListenerReadyMarker}');}});" +
    $"setTimeout(()=>exit({EgressExitListenerIdle}),{timeoutMs});";

  public static async Task<T> WithTransientRetryAsync<T>(
    Func<Task<T>> op,
    string label,
    int attempts = 3,
    Func<Task<T?>>? onRetry = null,
    Func<int, int>? delayMs = null,
    ILogSink? log = null,
    Func<int, CancellationToken, Task>? sleep = null,
    CancellationToken cancel = default) where T : class
  {
    var backoff = delayMs ?? (n => 400 * n);
    var delayFn = sleep ?? ((ms, ct) => Task.Delay(ms, ct));
    Exception? lastError = null;
    for (var attempt = 1; attempt <= attempts; attempt++)
    {
      try
      {
        return await op();
      }
      catch (Exception ex) when (ex is not OperationCanceledException || !cancel.IsCancellationRequested)
      {
        lastError = ex;
        var transient = TransientErrorPattern.IsMatch(ex.Message);
        if (!transient || attempt == attempts) break;
        if (onRetry is not null)
        {
          try
          {
            var adopted = await onRetry();
            if (adopted is not null) return adopted;
          }
          catch
          {
            // Fall through to retry below.
          }
        }
        log?.Warn($"Docker API transient failure on {label} (attempt {attempt}/{attempts}) — retrying", new { error = ex.Message });
        await delayFn(backoff(attempt), cancel);
      }
    }
    throw lastError!;
  }

  // -------------------------------------------------------------------------
  // SandboxProvider core methods
  // -------------------------------------------------------------------------

  public async Task<ICodeSandbox> CreateAsync(SandboxConfig config, CancellationToken cancel = default)
  {
    await EnsureSandboxNetworkAsync(cancel);
    var cpu = config.Resources?.Cpu ?? defaultCpu;
    var memoryMB = config.Resources?.MemoryMB ?? defaultMemoryMB;
    var image = config.Image ?? baseImage;

    if (!string.IsNullOrEmpty(config.TemplateId))
    {
      var template = await GetTemplateAsync(config.TemplateId, cancel);
      if (template is null)
      {
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.docker.error.templateMissing",
          new Dictionary<string, string> { ["templateId"] = config.TemplateId },
          "Cannot create a sandbox from template \"{{templateId}}\": it does not exist. Commit it first, or fetch it from the shared template store."));
      }
      image = template.Ref;
    }

    var publishPorts = ResolvePublishPorts(config.PublishPorts);
    var publishHostIp = ResolvePublishHostIp();

    var envArr = new JsonArray();
    if (config.Env is not null)
    {
      foreach (var (k, v) in config.Env) envArr.Add($"{k}={v}");
    }

    var labelsObj = new JsonObject
    {
      [$"{labelPrefix}.projectId"] = config.ProjectId,
      [$"{labelPrefix}.managed"] = "true"
    };
    if (config.Labels is not null)
    {
      foreach (var (k, v) in config.Labels)
      {
        if (k == $"{labelPrefix}.projectId" || k == $"{labelPrefix}.managed") continue;
        labelsObj[k] = v;
      }
    }

    var memoryBytes = (long)memoryMB * 1024L * 1024L;
    var portBindings = new JsonObject();
    var exposedPorts = new JsonObject();
    foreach (var port in publishPorts)
    {
      var key = $"{port}/tcp";
      portBindings[key] = new JsonArray { new JsonObject { ["HostIp"] = publishHostIp, ["HostPort"] = "" } };
      exposedPorts[key] = new JsonObject();
    }

    var hostConfig = new JsonObject
    {
      ["NanoCPUs"] = (long)Math.Round(cpu * 1e9),
      ["Memory"] = memoryBytes,
      ["MemorySwap"] = memoryBytes * 2,
      ["Init"] = true,
      ["PidsLimit"] = config.Resources?.PidsLimit ?? DefaultPidsLimit,
      ["SecurityOpt"] = new JsonArray { "no-new-privileges" },
      ["CapDrop"] = new JsonArray { "ALL" },
      ["CapAdd"] = new JsonArray { "CHOWN", "SETGID", "SETUID" },
      ["PortBindings"] = portBindings,
      ["Tmpfs"] = new JsonObject { ["/tmp"] = "rw,noexec,nosuid,size=256m" },
      ["ReadonlyPaths"] = new JsonArray
      {
        "/proc/asound",
        "/proc/bus",
        "/proc/fs",
        "/proc/irq",
        "/proc/sys",
        "/proc/sysrq-trigger"
      },
      ["MaskedPaths"] = new JsonArray
      {
        "/proc/kcore",
        "/proc/keys",
        "/proc/latency_stats",
        "/proc/sched_debug",
        "/proc/timer_list",
        "/proc/timer_stats",
        "/proc/self/environ",
        "/proc/1/environ"
      },
      ["NetworkMode"] = ResolveNetwork(),
      ["ExtraHosts"] = new JsonArray { "host.docker.internal:host-gateway" }
    };

    if (!string.IsNullOrEmpty(config.VolumeName))
    {
      labelsObj[$"{labelPrefix}.volumeName"] = config.VolumeName;
      hostConfig["Binds"] = new JsonArray { $"{config.VolumeName}:/workspace" };
    }

    if (!string.IsNullOrEmpty(config.RestartPolicy) && config.RestartPolicy != "no")
    {
      hostConfig["RestartPolicy"] = new JsonObject { ["Name"] = config.RestartPolicy };
    }

    var body = new JsonObject
    {
      ["Image"] = image,
      ["Env"] = envArr,
      ["Labels"] = labelsObj,
      ["HostConfig"] = hostConfig,
      ["ExposedPorts"] = exposedPorts
    };
    if (config.Command is { Count: > 0 })
    {
      var cmdArr = new JsonArray();
      foreach (var arg in config.Command) cmdArr.Add(arg);
      body["Cmd"] = cmdArr;
    }

    var createRes = await WithTransientRetryAsync(
      async () =>
      {
        var node = await DockerApiAsync("/containers/create", "POST", body, 120_000, null, cancel);
        return CodeSandboxSupport.ReadJsonString((node as JsonObject)?["Id"]) ?? "";
      },
      label: "containers/create",
      onRetry: !string.IsNullOrEmpty(config.VolumeName)
        ? () => FindContainerIdByLabelAsync($"{labelPrefix}.volumeName", config.VolumeName, cancel)
        : null,
      log: logger,
      sleep: sleepAsync,
      cancel: cancel);

    return BuildSandbox(createRes, config.ProjectId, "stopped");
  }

  public async Task<ICodeSandbox?> GetAsync(string id, CancellationToken cancel = default)
  {
    try { AssertContainerId(id); }
    catch
    {
      logger?.Debug("Cannot get sandbox container with an invalid id", new { id });
      return null;
    }
    try
    {
      var node = await DockerApiAsync($"/containers/{id}/json", "GET", null, 30_000, null, cancel);
      if (node is not JsonObject info) throw new InvalidOperationException($"Invalid Docker inspect response for sandbox {id}");
      var containerId = CodeSandboxSupport.ReadJsonString(info["Id"]);
      if (string.IsNullOrEmpty(containerId)) throw new InvalidOperationException($"Invalid Docker inspect response for sandbox {id}");
      var labels = CodeSandboxSupport.ReadStringMap((info["Config"] as JsonObject)?["Labels"]);
      var projectId = labels.GetValueOrDefault($"{labelPrefix}.projectId", "");
      var running = CodeSandboxSupport.ReadJsonBool((info["State"] as JsonObject)?["Running"]) == true;
      return BuildSandbox(containerId, projectId, running ? "running" : "stopped");
    }
    catch (DockerApiException ex) when (ex.Status == 404)
    {
      return null;
    }
  }

  public async Task<IPassiveSandboxReader?> ReadOnlyAsync(string id, CancellationToken cancel = default)
  {
    var desc = await DescribeAsync(id, cancel);
    if (desc?.Status != "running") return null;
    return new PassiveSandboxReader(
      exportFilesAsync: async (path, ct) =>
      {
        var current = await DescribeAsync(id, ct);
        if (current?.Status != "running") throw new InvalidOperationException("Passive sandbox files unavailable");
        return await ExportContainerFilesAsync(id, path, ct);
      });
  }

  public async Task<IReadOnlyList<ICodeSandbox>> ListAsync(string userId, CancellationToken cancel = default)
  {
    var filters = new JsonObject
    {
      ["label"] = new JsonArray { $"{labelPrefix}.managed=true" }
    }.ToJsonString(CodeSandboxSupport.CompactJson);
    var node = await DockerApiAsync($"/containers/json?all=true&filters={Uri.EscapeDataString(filters)}", "GET", null, 30_000, null, cancel);
    var result = new List<ICodeSandbox>();
    if (node is JsonArray arr)
    {
      foreach (var item in arr)
      {
        if (item is not JsonObject obj) continue;
        var id = CodeSandboxSupport.ReadJsonString(obj["Id"]);
        if (string.IsNullOrEmpty(id)) continue;
        var labels = CodeSandboxSupport.ReadStringMap(obj["Labels"]);
        var state = CodeSandboxSupport.ReadJsonString(obj["State"]);
        result.Add(BuildSandbox(
          id,
          labels.GetValueOrDefault($"{labelPrefix}.projectId", ""),
          state == "running" ? "running" : "stopped"));
      }
    }
    return result;
  }

  public async Task DestroyAsync(string id, CancellationToken cancel = default)
  {
    AssertContainerId(id);
    string? volumeName = null;
    try
    {
      if (await DockerApiAsync($"/containers/{id}/json", "GET", null, 30_000, null, cancel) is JsonObject info)
      {
        var labels = CodeSandboxSupport.ReadStringMap((info["Config"] as JsonObject)?["Labels"]);
        labels.TryGetValue($"{labelPrefix}.volumeName", out volumeName);
      }
    }
    catch
    {
      // Container may already be gone.
    }

    try
    {
      await DockerApiAsync($"/containers/{id}?force=true", "DELETE", null, 30_000, null, cancel);
    }
    catch (Exception ex)
    {
      logger?.Debug("Failed to destroy sandbox container (may already be removed)", new { id, error = ex.Message });
    }

    if (!string.IsNullOrEmpty(volumeName))
    {
      try
      {
        await DockerApiAsync($"/volumes/{volumeName}", "DELETE", null, 30_000, null, cancel);
        logger?.Debug("Removed sandbox volume", new { volumeName });
      }
      catch (Exception ex)
      {
        logger?.Debug("Failed to remove sandbox volume (may already be removed)", new { volumeName, error = ex.Message });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Volumes
  // -------------------------------------------------------------------------

  public async Task CreateVolumeAsync(string name, CancellationToken cancel = default)
  {
    try
    {
      await DockerApiAsync("/volumes/create", "POST", new JsonObject { ["Name"] = name }, 30_000, null, cancel);
    }
    catch (Exception ex) when (ex.Message.Contains("409", StringComparison.Ordinal))
    {
      // Idempotent success.
    }
  }

  public async Task RemoveVolumeAsync(string name, CancellationToken cancel = default)
  {
    try
    {
      await DockerApiAsync($"/volumes/{name}", "DELETE", null, 30_000, null, cancel);
    }
    catch (Exception ex)
    {
      logger?.Debug("Failed to remove volume", new { name, error = ex.Message });
    }
  }

  public async Task<bool> VolumeExistsAsync(string name, CancellationToken cancel = default)
  {
    try
    {
      await DockerApiAsync($"/volumes/{name}", "GET", null, 30_000, null, cancel);
      return true;
    }
    catch
    {
      return false;
    }
  }

  public async Task<IReadOnlyList<SandboxVolumeInfo>> ListVolumesAsync(ListVolumesOptions? options = null, CancellationToken cancel = default)
  {
    var listed = await DockerApiAsync("/volumes", "GET", null, 30_000, null, cancel) as JsonObject;
    HashSet<string>? unattached = null;
    try
    {
      var danglingFilter = Uri.EscapeDataString("{\"dangling\":[\"true\"]}");
      var dangling = await DockerApiAsync($"/volumes?filters={danglingFilter}", "GET", null, 30_000, null, cancel) as JsonObject;
      unattached = new HashSet<string>(StringComparer.Ordinal);
      if (dangling?["Volumes"] is JsonArray dArr)
      {
        foreach (var v in dArr)
        {
          if (CodeSandboxSupport.ReadJsonString((v as JsonObject)?["Name"]) is { } n) unattached.Add(n);
        }
      }
    }
    catch (Exception ex)
    {
      logger?.Warn(
        "Could not determine volume attachment — reporting every volume as attached so nothing is reclaimed on a guess",
        new { error = ex.Message });
    }

    var volumes = new List<SandboxVolumeInfo>();
    if (listed?["Volumes"] is JsonArray vArr)
    {
      foreach (var item in vArr)
      {
        if (item is not JsonObject vol) continue;
        var name = CodeSandboxSupport.ReadJsonString(vol["Name"]);
        if (string.IsNullOrEmpty(name)) continue;
        if (!string.IsNullOrEmpty(options?.NamePrefix) && !name.StartsWith(options.NamePrefix, StringComparison.Ordinal)) continue;
        var attached = unattached is null || !unattached.Contains(name);
        if (options?.Attached is not null && options.Attached.Value != attached) continue;
        var size = CodeSandboxSupport.ReadJsonInt64((vol["UsageData"] as JsonObject)?["Size"]);
        volumes.Add(new SandboxVolumeInfo(
          Name: name,
          Attached: attached,
          CreatedAt: CodeSandboxSupport.ReadJsonString(vol["CreatedAt"]),
          SizeBytes: size is >= 0 ? size : null));
      }
    }
    return volumes;
  }

  // -------------------------------------------------------------------------
  // Templates
  // -------------------------------------------------------------------------

  private string TemplateRepository =>
    configTemplateRepository ?? env("SANDBOX_TEMPLATE_REPOSITORY") ?? DefaultTemplateRepository;

  private string TemplateRegistry =>
    configTemplateRegistry ?? env("SANDBOX_TEMPLATE_REGISTRY") ?? "";

  private string TemplateRegistryAuth =>
    configTemplateRegistryAuth ?? env("SANDBOX_TEMPLATE_REGISTRY_AUTH") ?? EmptyRegistryAuth;

  private static void AssertCapturePath(string path)
  {
    if (!ValidCapturePath.IsMatch(path) || path.Contains("..", StringComparison.Ordinal))
    {
      var preview = path.Length > 64 ? path[..64] : path;
      throw new ArgumentException($"Invalid capture path {JsonSerializer.Serialize(preview)}: must be absolute");
    }
  }

  private static string ParentOf(string path)
  {
    var trimmed = path.EndsWith('/') && path.Length > 1 ? path[..^1] : path;
    var index = trimmed.LastIndexOf('/');
    return index <= 0 ? "/" : trimmed[..index];
  }

  private void AssertRegistryConfigured()
  {
    if (string.IsNullOrEmpty(TemplateRegistry))
    {
      throw new InvalidOperationException(
        "No shared template store is configured for the Docker sandbox provider. " +
        "Set `templateRegistry` (or SANDBOX_TEMPLATE_REGISTRY) to a Docker registry " +
        "host to publish and fetch templates across hosts.");
    }
  }

  private async Task ExecInCaptureContainerAsync(string containerId, string command, CancellationToken cancel)
  {
    var created = await DockerApiAsync($"/containers/{containerId}/exec", "POST", new JsonObject
    {
      ["Cmd"] = new JsonArray { "sh", "-c", command },
      ["AttachStdout"] = true,
      ["AttachStderr"] = true
    }, 30_000, null, cancel) as JsonObject;
    var execId = CodeSandboxSupport.ReadJsonString(created?["Id"]) ?? "";
    await DockerApiAsync($"/exec/{execId}/start", "POST", new JsonObject { ["Detach"] = false, ["Tty"] = false }, 30_000, null, cancel);
    var inspected = await DockerApiAsync($"/exec/{execId}/json", "GET", null, 30_000, null, cancel) as JsonObject;
    var exitCode = CodeSandboxSupport.ReadJsonInt32(inspected?["ExitCode"]);
    if (exitCode != 0)
    {
      throw new InvalidOperationException(
        $"Command failed inside capture container (exit {(exitCode.HasValue ? exitCode.Value.ToString(CultureInfo.InvariantCulture) : "null")}): {command}");
    }
  }

  private async Task RemoveContainerBestEffortAsync(string containerRef, CancellationToken cancel)
  {
    try
    {
      await DockerApiAsync($"/containers/{containerRef}?force=true", "DELETE", null, 30_000, null, cancel);
    }
    catch (Exception ex)
    {
      logger?.Debug("Capture container removal failed (it may already be gone)", new { containerRef, error = ex.Message });
    }
  }

  private async Task<HashSet<string>?> InUseImageRefsAsync(CancellationToken cancel)
  {
    try
    {
      var node = await DockerApiAsync("/containers/json?all=true", "GET", null, 30_000, null, cancel);
      var refs = new HashSet<string>(StringComparer.Ordinal);
      if (node is JsonArray arr)
      {
        foreach (var item in arr)
        {
          if (item is not JsonObject c) continue;
          if (CodeSandboxSupport.ReadJsonString(c["Image"]) is { Length: > 0 } img) refs.Add(img);
          if (CodeSandboxSupport.ReadJsonString(c["ImageID"]) is { Length: > 0 } id)
            refs.Add(id.StartsWith("sha256:", StringComparison.Ordinal) ? id["sha256:".Length..] : id);
        }
      }
      return refs;
    }
    catch (Exception ex)
    {
      logger?.Warn("Could not list containers to determine template usage — assuming in use", new { error = ex.Message });
      return null;
    }
  }

  private static bool IsImageInUse(HashSet<string>? inUse, string templateRef, string imageId)
  {
    if (inUse is null) return true;
    if (inUse.Contains(templateRef)) return true;
    var bare = imageId.StartsWith("sha256:", StringComparison.Ordinal) ? imageId["sha256:".Length..] : imageId;
    if (string.IsNullOrEmpty(bare)) return false;
    foreach (var used in inUse)
    {
      if (used == bare || bare.StartsWith(used, StringComparison.Ordinal) || used.StartsWith(bare, StringComparison.Ordinal))
        return true;
    }
    return false;
  }

  public async Task<SandboxTemplate> CommitTemplateAsync(CommitTemplateOptions options, CancellationToken cancel = default)
  {
    AssertTemplateId(options.TemplateId);
    var capturePaths = options.CapturePaths ?? [];
    foreach (var path in capturePaths) AssertCapturePath(path);

    var repo = TemplateRepository;
    var imageRef = $"{repo}:{options.TemplateId}";
    var captureName = $"mol-capture-{options.TemplateId}";

    await RemoveContainerBestEffortAsync(captureName, cancel);

    var labelsObj = new JsonObject
    {
      [$"{labelPrefix}.template.id"] = options.TemplateId
    };
    if (!string.IsNullOrEmpty(options.Label))
      labelsObj[$"{labelPrefix}.template.label"] = options.Label;

    var created = await DockerApiAsync($"/containers/create?name={captureName}", "POST", new JsonObject
    {
      ["Image"] = baseImage,
      ["Cmd"] = new JsonArray { "tail", "-f", "/dev/null" },
      ["Labels"] = labelsObj,
      ["HostConfig"] = new JsonObject
      {
        ["NetworkMode"] = "none",
        ["AutoRemove"] = false,
        ["RestartPolicy"] = new JsonObject { ["Name"] = "" },
        ["CapDrop"] = new JsonArray { "ALL" },
        ["CapAdd"] = new JsonArray { "CHOWN", "SETGID", "SETUID" },
        ["SecurityOpt"] = new JsonArray { "no-new-privileges" },
        ["Memory"] = 2L * 1024 * 1024 * 1024,
        ["MemorySwap"] = 2L * 1024 * 1024 * 1024,
        ["PidsLimit"] = 256
      }
    }, 30_000, null, cancel) as JsonObject;
    var captureId = CodeSandboxSupport.ReadJsonString(created?["Id"]) ?? "";

    try
    {
      await DockerApiAsync($"/containers/{captureId}/start", "POST", null, 30_000, null, cancel);
      foreach (var path in capturePaths)
      {
        var parent = ParentOf(path);
        await ExecInCaptureContainerAsync(captureId, $"mkdir -p '{parent}'", cancel);
        var archive = await DockerDownloadAsync(
          $"/containers/{options.SandboxId}/archive?path={Uri.EscapeDataString(path)}",
          TransferTimeoutMs,
          cancel);
        await DockerUploadAsync(
          $"/containers/{captureId}/archive?path={Uri.EscapeDataString(parent)}",
          archive,
          TransferTimeoutMs,
          cancel);
        await ExecInCaptureContainerAsync(
          captureId,
          $"find '{path}' -type f -perm /6000 -exec chmod a-s {{}} + 2>/dev/null; exit 0",
          cancel);
      }

      var query = new StringBuilder();
      query.Append("container=").Append(Uri.EscapeDataString(captureId));
      query.Append("&repo=").Append(Uri.EscapeDataString(repo));
      query.Append("&tag=").Append(Uri.EscapeDataString(options.TemplateId));
      query.Append("&pause=false");
      if (!string.IsNullOrEmpty(options.Label))
        query.Append("&comment=").Append(Uri.EscapeDataString(options.Label));
      await DockerApiAsync($"/commit?{query}", "POST", null, CommitTimeoutMs, null, cancel);
    }
    finally
    {
      await RemoveContainerBestEffortAsync(captureId, cancel);
    }

    var template = await GetTemplateAsync(options.TemplateId, cancel);
    if (template is null)
      throw new InvalidOperationException($"Template \"{options.TemplateId}\" was committed as {imageRef} but cannot be read back");
    return template;
  }

  public async Task<SandboxTemplate?> GetTemplateAsync(string templateId, CancellationToken cancel = default)
  {
    AssertTemplateId(templateId);
    var imageRef = $"{TemplateRepository}:{templateId}";
    JsonObject? image;
    try
    {
      image = await DockerApiAsync($"/images/{Uri.EscapeDataString(imageRef)}/json", "GET", null, 30_000, null, cancel) as JsonObject;
    }
    catch (Exception ex) when (Template404Pattern.IsMatch(ex.Message) || ex is DockerApiException { Status: 404 })
    {
      return null;
    }
    if (image is null) return null;

    var inUse = await InUseImageRefsAsync(cancel);
    var labels = CodeSandboxSupport.ReadStringMap((image["Config"] as JsonObject)?["Labels"]);
    var id = labels.GetValueOrDefault($"{labelPrefix}.template.id") ?? templateId;
    var label = labels.TryGetValue($"{labelPrefix}.template.label", out var l) && !string.IsNullOrEmpty(l) ? l : null;
    return new SandboxTemplate(
      Id: id,
      Ref: imageRef,
      CreatedAt: CodeSandboxSupport.ReadJsonString(image["Created"]) ?? "",
      SizeBytes: CodeSandboxSupport.ReadJsonInt64(image["Size"]),
      InUse: IsImageInUse(inUse, imageRef, CodeSandboxSupport.ReadJsonString(image["Id"]) ?? ""),
      Label: label);
  }

  public async Task<IReadOnlyList<SandboxTemplate>> ListTemplatesAsync(ListTemplatesOptions? options = null, CancellationToken cancel = default)
  {
    var repo = TemplateRepository;
    var filters = Uri.EscapeDataString(new JsonObject
    {
      ["reference"] = new JsonArray { $"{repo}:*" }
    }.ToJsonString(CodeSandboxSupport.CompactJson));
    var images = await DockerApiAsync($"/images/json?filters={filters}", "GET", null, 30_000, null, cancel);
    var inUse = await InUseImageRefsAsync(cancel);

    var templates = new List<SandboxTemplate>();
    if (images is JsonArray arr)
    {
      foreach (var item in arr)
      {
        if (item is not JsonObject img) continue;
        if (img["RepoTags"] is not JsonArray tags) continue;
        var labels = CodeSandboxSupport.ReadStringMap(img["Labels"]);
        var createdUnix = CodeSandboxSupport.ReadJsonInt64(img["Created"]);
        var createdAt = createdUnix.HasValue
          ? DateTimeOffset.FromUnixTimeSeconds(createdUnix.Value).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture)
          : "";
        var size = CodeSandboxSupport.ReadJsonInt64(img["Size"]);
        var imgId = CodeSandboxSupport.ReadJsonString(img["Id"]) ?? "";
        var label = labels.TryGetValue($"{labelPrefix}.template.label", out var l) && !string.IsNullOrEmpty(l) ? l : null;

        foreach (var tagNode in tags)
        {
          var tag = CodeSandboxSupport.ReadJsonString(tagNode);
          if (tag is null || !tag.StartsWith($"{repo}:", StringComparison.Ordinal)) continue;
          var id = labels.GetValueOrDefault($"{labelPrefix}.template.id") ?? tag[(repo.Length + 1)..];
          if (!string.IsNullOrEmpty(options?.IdPrefix) && !id.StartsWith(options.IdPrefix, StringComparison.Ordinal)) continue;
          templates.Add(new SandboxTemplate(
            Id: id,
            Ref: tag,
            CreatedAt: createdAt,
            SizeBytes: size,
            InUse: IsImageInUse(inUse, tag, imgId),
            Label: label));
        }
      }
    }
    return templates;
  }

  public async Task RemoveTemplateAsync(string templateId, CancellationToken cancel = default)
  {
    var template = await GetTemplateAsync(templateId, cancel);
    if (template is null) return;
    if (template.InUse)
    {
      throw new InvalidOperationException(
        $"Refusing to remove template \"{templateId}\" ({template.Ref}): a sandbox is still " +
        "backed by it, and removing it would destroy that sandbox.");
    }
    await DockerApiAsync($"/images/{Uri.EscapeDataString(template.Ref)}", "DELETE", null, 30_000, null, cancel);
  }

  public async Task PublishTemplateAsync(string templateId, CancellationToken cancel = default)
  {
    AssertRegistryConfigured();
    var template = await GetTemplateAsync(templateId, cancel);
    if (template is null)
      throw new InvalidOperationException($"Cannot publish template \"{templateId}\": it does not exist locally");

    var remoteRepo = $"{TemplateRegistry}/{TemplateRepository}";
    var remoteFull = $"{remoteRepo}:{templateId}";
    await DockerApiAsync(
      $"/images/{Uri.EscapeDataString(template.Ref)}/tag?repo={Uri.EscapeDataString(remoteRepo)}&tag={Uri.EscapeDataString(templateId)}",
      "POST", null, 30_000, null, cancel);
    var pushed = await DockerApiAsync(
      $"/images/{Uri.EscapeDataString(remoteRepo)}/push?tag={Uri.EscapeDataString(templateId)}",
      "POST", null, RegistryTimeoutMs,
      new Dictionary<string, string> { ["X-Registry-Auth"] = TemplateRegistryAuth },
      cancel);
    AssertNoStreamError(CodeSandboxSupport.ReadJsonString(pushed), $"push of {remoteFull}");
  }

  public async Task<SandboxTemplate?> FetchTemplateAsync(string templateId, CancellationToken cancel = default)
  {
    AssertRegistryConfigured();
    var remoteRepo = $"{TemplateRegistry}/{TemplateRepository}";
    var remoteFull = $"{remoteRepo}:{templateId}";
    try
    {
      var pulled = await DockerApiAsync(
        $"/images/create?fromImage={Uri.EscapeDataString(remoteRepo)}&tag={Uri.EscapeDataString(templateId)}",
        "POST", null, RegistryTimeoutMs,
        new Dictionary<string, string> { ["X-Registry-Auth"] = TemplateRegistryAuth },
        cancel);
      AssertNoStreamError(CodeSandboxSupport.ReadJsonString(pulled), $"pull of {remoteFull}");
    }
    catch (Exception ex) when (Registry404Pattern.IsMatch(ex.Message) || ex is DockerApiException { Status: 404 })
    {
      return null;
    }

    await DockerApiAsync(
      $"/images/{Uri.EscapeDataString(remoteFull)}/tag?repo={Uri.EscapeDataString(TemplateRepository)}&tag={Uri.EscapeDataString(templateId)}",
      "POST", null, 30_000, null, cancel);
    return await GetTemplateAsync(templateId, cancel);
  }

  // -------------------------------------------------------------------------
  // Inspection
  // -------------------------------------------------------------------------

  public SandboxDescriptor ToDescriptor(JsonObject info)
  {
    var labels = CodeSandboxSupport.ReadStringMap((info["Config"] as JsonObject)?["Labels"]);
    var startedAt = CodeSandboxSupport.ReadJsonString((info["State"] as JsonObject)?["StartedAt"]);
    string? volumeFromMount = null;
    if (info["Mounts"] is JsonArray mounts)
    {
      foreach (var m in mounts)
      {
        if (m is JsonObject mo && CodeSandboxSupport.ReadJsonString(mo["Type"]) == "volume")
        {
          volumeFromMount = CodeSandboxSupport.ReadJsonString(mo["Name"]);
          break;
        }
      }
    }

    var advertisedHost = endpoint.IsTcp ? endpoint.Host : null;
    var ports = new List<SandboxPortMapping>();
    if ((info["NetworkSettings"] as JsonObject)?["Ports"] is JsonObject portsObj)
    {
      foreach (var (spec, bindingsNode) in portsObj)
      {
        var portPart = spec.Split('/')[0];
        if (!int.TryParse(portPart, NumberStyles.None, CultureInfo.InvariantCulture, out var sandboxPort)) continue;
        if (bindingsNode is not JsonArray bindings) continue;
        foreach (var bNode in bindings)
        {
          if (bNode is not JsonObject binding) continue;
          var hostPortStr = CodeSandboxSupport.ReadJsonString(binding["HostPort"]);
          if (!int.TryParse(hostPortStr, NumberStyles.None, CultureInfo.InvariantCulture, out var hostPort) || hostPort <= 0) continue;
          var hostIp = CodeSandboxSupport.ReadJsonString(binding["HostIp"]);
          var bindAll = string.IsNullOrEmpty(hostIp) || hostIp is "0.0.0.0" or "::";
          ports.Add(new SandboxPortMapping(sandboxPort, bindAll ? (advertisedHost ?? "127.0.0.1") : hostIp!, hostPort));
        }
      }
    }

    var running = CodeSandboxSupport.ReadJsonBool((info["State"] as JsonObject)?["Running"]) == true;
    return new SandboxDescriptor(
      Id: CodeSandboxSupport.ReadJsonString(info["Id"]) ?? "",
      ProjectId: labels.GetValueOrDefault($"{labelPrefix}.projectId"),
      Status: running ? "running" : "stopped",
      Labels: labels,
      CreatedAt: CodeSandboxSupport.ReadJsonString(info["Created"]),
      StartedAt: string.IsNullOrEmpty(startedAt) || startedAt == NeverStarted ? null : startedAt,
      TemplateRef: CodeSandboxSupport.ReadJsonString((info["Config"] as JsonObject)?["Image"]) ?? CodeSandboxSupport.ReadJsonString(info["Image"]),
      VolumeName: labels.GetValueOrDefault($"{labelPrefix}.volumeName") ?? volumeFromMount,
      Ports: ports);
  }

  public async Task<SandboxDescriptor?> DescribeAsync(string id, CancellationToken cancel = default)
  {
    try
    {
      var node = await DockerApiAsync($"/containers/{id}/json", "GET", null, 30_000, null, cancel);
      return node is JsonObject info ? ToDescriptor(info) : null;
    }
    catch (DockerApiException ex) when (ex.Status == 404)
    {
      return null;
    }
    catch (Exception ex) when (ex is not DockerApiException && LegacyDescribe404Pattern.IsMatch(ex.Message))
    {
      return null;
    }
  }

  public async Task<IReadOnlyList<SandboxDescriptor>> FindAsync(SandboxQuery? query = null, CancellationToken cancel = default)
  {
    var labelFilters = new JsonArray();
    if (query?.Labels is not null)
    {
      foreach (var (k, v) in query.Labels) labelFilters.Add($"{k}={v}");
    }
    if (!string.IsNullOrEmpty(query?.ProjectId))
      labelFilters.Add($"{labelPrefix}.projectId={query.ProjectId}");

    var path = labelFilters.Count > 0
      ? $"/containers/json?all=true&filters={Uri.EscapeDataString(new JsonObject { ["label"] = labelFilters }.ToJsonString(CodeSandboxSupport.CompactJson))}"
      : "/containers/json?all=true";

    var listed = await DockerApiAsync(path, "GET", null, 30_000, null, cancel);
    var descriptors = new List<SandboxDescriptor>();
    if (listed is JsonArray arr)
    {
      foreach (var item in arr)
      {
        var id = CodeSandboxSupport.ReadJsonString((item as JsonObject)?["Id"]);
        if (string.IsNullOrEmpty(id)) continue;
        var desc = await DescribeAsync(id, cancel);
        if (desc is null)
        {
          logger?.Debug("Sandbox vanished between listing and inspection", new { id });
          continue;
        }
        if (query?.Statuses is not null && !query.Statuses.Contains(desc.Status)) continue;
        descriptors.Add(desc);
      }
    }
    return descriptors;
  }

  // -------------------------------------------------------------------------
  // Capacity
  // -------------------------------------------------------------------------

  [StructLayout(LayoutKind.Sequential)]
  private struct LinuxStatVfs
  {
    public ulong Fbsize;
    public ulong Ffrsize;
    public ulong Fblocks;
    public ulong Fbfree;
    public ulong Fbavail;
    public ulong Ffiles;
    public ulong Fffree;
    public ulong Ffavail;
    public ulong Ffsid;
    public ulong Fflag;
    public ulong Fnamemax;
    public int Spare0, Spare1, Spare2, Spare3, Spare4, Spare5;
  }

  [DllImport("libc", EntryPoint = "statvfs", SetLastError = true)]
  private static extern int StatVfsNative(string path, out LinuxStatVfs buf);

  private static Task<DockerFilesystemStats> DefaultStatFsAsync(string path, CancellationToken cancel)
  {
    cancel.ThrowIfCancellationRequested();
    if (OperatingSystem.IsLinux())
    {
      if (StatVfsNative(path, out var st) == 0)
      {
        var bsize = st.Ffrsize > 0 ? (long)st.Ffrsize : (long)st.Fbsize;
        return Task.FromResult(new DockerFilesystemStats(bsize, (long)st.Fbavail, (long)st.Fffree));
      }
      throw new IOException($"statvfs failed for {path} (errno {Marshal.GetLastPInvokeError()})");
    }
    var drive = new DriveInfo(Path.GetPathRoot(path) ?? "/");
    return Task.FromResult(new DockerFilesystemStats(1, drive.AvailableFreeSpace, 0));
  }

  private static async Task<long?> DefaultAvailableMemoryBytesAsync(CancellationToken cancel)
  {
    try
    {
      var meminfo = await File.ReadAllTextAsync("/proc/meminfo", cancel);
      var match = Regex.Match(meminfo, @"^MemAvailable:\s+(\d+)\s+kB", RegexOptions.Multiline);
      if (match.Success && long.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var kb) && kb > 0)
        return kb * 1024L;
    }
    catch
    {
      // Non-Linux or unreadable /proc/meminfo.
    }
    var gcInfo = GC.GetGCMemoryInfo();
    return gcInfo.TotalAvailableMemoryBytes > 0 ? gcInfo.TotalAvailableMemoryBytes : null;
  }

  public async Task<SandboxCapacity> CapacityAsync(CancellationToken cancel = default)
  {
    if (!endpoint.IsSocket)
    {
      return new SandboxCapacity(
        Admits: null,
        Detail:
          "The Docker daemon is reached over a TCP endpoint, so this process cannot measure the " +
          "storage or memory the daemon actually writes to. No headroom is reported rather than " +
          "reporting this machine's numbers for a different machine.",
        Headroom: new SandboxCapacityHeadroom());
    }

    var notes = new List<string>();
    long? diskBytes = null;
    long? inodes = null;
    long? memoryBytes = null;
    var rootDir = "/var/lib/docker";

    try
    {
      var info = await DockerApiAsync("/info", "GET", null, 30_000, null, cancel) as JsonObject;
      if (CodeSandboxSupport.ReadJsonString(info?["DockerRootDir"]) is { Length: > 0 } dir)
        rootDir = dir;
    }
    catch (Exception ex)
    {
      logger?.Warn("Could not read DockerRootDir from the daemon — assuming the default", new { error = ex.Message });
      notes.Add($"could not read the daemon's storage root, assumed {rootDir}");
    }

    try
    {
      var statFn = customTransport?.StatFsAsync ?? DefaultStatFsAsync;
      var stats = await statFn(rootDir, cancel);
      diskBytes = stats.Bavail * stats.Bsize;
      if (stats.Ffree > 0) inodes = stats.Ffree;
    }
    catch (Exception ex)
    {
      logger?.Warn("Could not measure free space on the daemon storage root", new { rootDir, error = ex.Message });
      notes.Add($"free space on {rootDir} is unmeasurable");
    }

    var memFn = customTransport?.AvailableMemoryBytesAsync ?? DefaultAvailableMemoryBytesAsync;
    memoryBytes = await memFn(cancel);
    if (memoryBytes is null)
      notes.Add("available memory is unreadable on this platform");

    var detail = notes.Count > 0
      ? $"Measured the host backing the local Docker daemon ({rootDir}); {string.Join("; ", notes)}."
      : $"Measured the host backing the local Docker daemon ({rootDir}).";
    return new SandboxCapacity(null, detail, new SandboxCapacityHeadroom(diskBytes, inodes, memoryBytes));
  }

  // -------------------------------------------------------------------------
  // Egress verification (2-leg probe)
  // -------------------------------------------------------------------------

  private static int IntEnv(string? raw, int fallback, int min, int max)
  {
    var value = int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : fallback;
    return Math.Min(max, Math.Max(min, value));
  }

  private List<(string Host, int Port)> ProbeTargets()
  {
    var raw = env("SANDBOX_EGRESS_PROBE_TARGETS") ?? "1.1.1.1:443,8.8.8.8:443";
    var targets = new List<(string, int)>();
    foreach (var entry in raw.Split(','))
    {
      var match = ProbeTargetEntryPattern.Match(entry);
      if (!match.Success) continue;
      var host = match.Groups[1].Value;
      if (!int.TryParse(match.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var port)) continue;
      if (CodeSandboxSupport.IsStrictIpv4(host) && port is > 0 and < 65_536)
        targets.Add((host, port));
    }
    return targets;
  }

  private HashSet<int> AllowedHostPorts()
  {
    var raw = env("SANDBOX_ALLOWED_HOST_PORTS") ?? string.Join(",",
      env("SANDBOX_EGRESS_PROXY_PORT") ?? "3129",
      env("SANDBOX_DB_PORT") ?? "5432",
      env("MINIO_PORT") ?? "9000");
    var ports = new HashSet<int>();
    foreach (var entry in raw.Split(','))
    {
      if (int.TryParse(entry.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var port) && port is > 0 and < 65_536)
        ports.Add(port);
    }
    return ports;
  }

  private async Task<(string? Id, string? Failure)> StartProbeContainerAsync(
    string name,
    string script,
    string networkMode,
    CancellationToken cancel)
  {
    try
    {
      var created = await DockerApiAsync($"/containers/create?name={name}", "POST", new JsonObject
      {
        ["Image"] = baseImage,
        ["Cmd"] = new JsonArray { "node", "-e", script },
        ["Env"] = new JsonArray
        {
          "HTTP_PROXY=",
          "HTTPS_PROXY=",
          "http_proxy=",
          "https_proxy=",
          "NO_PROXY=",
          "no_proxy=",
          "NODE_USE_ENV_PROXY=",
          "NODE_OPTIONS="
        },
        ["Labels"] = new JsonObject { [$"{labelPrefix}.egress-probe"] = "true" },
        ["Tty"] = true,
        ["HostConfig"] = new JsonObject
        {
          ["AutoRemove"] = false,
          ["RestartPolicy"] = new JsonObject { ["Name"] = "" },
          ["Memory"] = 128L * 1024 * 1024,
          ["MemorySwap"] = 128L * 1024 * 1024,
          ["NanoCPUs"] = 250_000_000L,
          ["PidsLimit"] = 32,
          ["CapDrop"] = new JsonArray { "ALL" },
          ["SecurityOpt"] = new JsonArray { "no-new-privileges" },
          ["ReadonlyRootfs"] = true,
          ["Tmpfs"] = new JsonObject { ["/tmp"] = "rw,noexec,nosuid,size=8m" },
          ["NetworkMode"] = networkMode
        }
      }, 30_000, null, cancel) as JsonObject;
      var id = CodeSandboxSupport.ReadJsonString(created?["Id"]) ?? "";
      await DockerApiAsync($"/containers/{id}/start", "POST", null, 30_000, null, cancel);
      return (id, null);
    }
    catch (Exception ex)
    {
      return (null, ex.Message);
    }
  }

  private async Task RemoveProbeContainerAsync(string containerRef, CancellationToken cancel)
  {
    try
    {
      await DockerApiAsync($"/containers/{containerRef}?force=true", "DELETE", null, 30_000, null, cancel);
    }
    catch (Exception ex)
    {
      logger?.Warn("Failed to remove egress probe container", new { containerRef, error = ex.Message });
    }
  }

  private async Task<int?> WaitForContainerExitAsync(string id, int timeoutMs, CancellationToken cancel)
  {
    try
    {
      var waited = await DockerApiAsync($"/containers/{id}/wait", "POST", null, timeoutMs, null, cancel) as JsonObject;
      return CodeSandboxSupport.ReadJsonInt32(waited?["StatusCode"]);
    }
    catch
    {
      return null;
    }
  }

  private async Task<string?> ResolveHostGatewayIpAsync(CancellationToken cancel)
  {
    try
    {
      var info = await DockerApiAsync("/info", "GET", null, 30_000, null, cancel) as JsonObject;
      var gw = CodeSandboxSupport.ReadJsonString(info?["HostGatewayIP"]);
      if (CodeSandboxSupport.IsStrictIp(gw)) return gw;
    }
    catch
    {
      // Fall through to bridge lookup.
    }
    try
    {
      var bridge = await DockerApiAsync("/networks/bridge", "GET", null, 30_000, null, cancel) as JsonObject;
      if ((bridge?["IPAM"] as JsonObject)?["Config"] is JsonArray configs)
      {
        foreach (var entry in configs)
        {
          var gw = CodeSandboxSupport.ReadJsonString((entry as JsonObject)?["Gateway"]);
          if (CodeSandboxSupport.IsStrictIp(gw)) return gw;
        }
      }
    }
    catch
    {
      // Reported as inconclusive.
    }
    return null;
  }

  private async Task<(string Result, string Detail)> ProbeHostPortAsync(string network, int timeoutMs, CancellationToken cancel)
  {
    var gateway = await ResolveHostGatewayIpAsync(cancel);
    if (gateway is null)
    {
      return ("inconclusive",
        "could not determine the host-gateway IP, so the INPUT-chain deny (host-bound ports: " +
        $"SSH, Redis, monitoring, the MinIO console, this API) could not be verified. {EgressRemediation}");
    }

    var allowed = AllowedHostPorts();
    var port = 0;
    for (var attempt = 0; attempt < 8 && port == 0; attempt++)
    {
      var candidate = Random.Shared.Next(HostProbePortMin, HostProbePortMax);
      if (!allowed.Contains(candidate)) port = candidate;
    }
    if (port == 0)
    {
      return ("inconclusive", "every candidate port collided with SANDBOX_ALLOWED_HOST_PORTS");
    }

    var listenerName = $"{EgressProbeNamePrefix}l-{Guid.NewGuid().ToString("N")[..10]}";
    var clientName = $"{EgressProbeNamePrefix}c-{Guid.NewGuid().ToString("N")[..10]}";
    try
    {
      var (listenerId, listenerFail) = await StartProbeContainerAsync(
        listenerName,
        BuildEgressListenerScript(port, timeoutMs + 5_000),
        "host",
        cancel);
      if (listenerFail is not null || string.IsNullOrEmpty(listenerId))
      {
        return ("inconclusive", $"host listener could not start: {listenerFail} (INPUT-chain deny unverified)");
      }

      var readyBudget = IntEnv(env("SANDBOX_EGRESS_LISTENER_READY_MS"), 5_000, 100, 30_000);
      var ready = false;
      for (var waited = 0; waited < readyBudget && !ready; waited += 100)
      {
        string logs = "";
        try
        {
          var logsNode = await DockerApiAsync($"/containers/{listenerId}/logs?stdout=1&stderr=1", "GET", null, 30_000, null, cancel);
          logs = CodeSandboxSupport.ReadJsonString(logsNode) ?? logsNode?.ToJsonString() ?? "";
        }
        catch
        {
          logs = "";
        }
        if (logs.Contains(EgressListenerReadyMarker, StringComparison.Ordinal))
        {
          ready = true;
          break;
        }
        await sleepAsync(100, cancel);
      }
      if (!ready)
      {
        return ("inconclusive", $"listener on {gateway}:{port} never reported ready (INPUT-chain deny unverified)");
      }

      var (clientId, clientFail) = await StartProbeContainerAsync(
        clientName,
        BuildEgressProbeScript([(gateway, port)], timeoutMs),
        network,
        cancel);
      if (clientFail is not null || string.IsNullOrEmpty(clientId))
      {
        return ("inconclusive", $"host-port client could not start: {clientFail} (INPUT-chain deny unverified)");
      }

      var code = await WaitForContainerExitAsync(clientId, timeoutMs + 10_000, cancel);
      if (code == EgressExitOpen)
      {
        return ("reachable",
          $"a container on \"{network}\" opened TCP to the host at {gateway}:{port}, which is " +
          "NOT an allowed host port. The INPUT-chain deny is not in effect, so sandboxes can " +
          $"reach host-bound services (SSH, Redis, monitoring, the MinIO console, this API). {EgressRemediation}");
      }
      if (code == EgressExitBlocked)
      {
        return ("blocked", $"host {gateway}:{port} refused (INPUT deny verified)");
      }
      return ("inconclusive", $"host-port probe exited {(code.HasValue ? code.Value.ToString(CultureInfo.InvariantCulture) : "null")} (INPUT-chain deny unverified)");
    }
    catch (Exception ex)
    {
      return ("inconclusive", ex.Message);
    }
    finally
    {
      await RemoveProbeContainerAsync(listenerName, CancellationToken.None);
      await RemoveProbeContainerAsync(clientName, CancellationToken.None);
    }
  }

  public async Task<EgressVerdict> VerifyEgressAsync(CancellationToken cancel = default)
  {
    var targets = ProbeTargets();
    if (targets.Count == 0)
    {
      return new EgressVerdict(
        State: "inconclusive",
        Detail: "No valid literal ip:port probe targets configured.",
        Remediation: "Set SANDBOX_EGRESS_PROBE_TARGETS to comma-separated ip:port values.");
    }
    var timeoutMs = IntEnv(env("SANDBOX_EGRESS_PROBE_TIMEOUT_MS"), 3_000, 500, 15_000);
    var network = ResolveNetwork();

    var outboundName = $"{EgressProbeNamePrefix}o-{Guid.NewGuid().ToString("N")[..10]}";
    (string Result, string Detail) outbound;
    try
    {
      var (startedId, failure) = await StartProbeContainerAsync(
        outboundName,
        BuildEgressProbeScript(targets, timeoutMs),
        network,
        cancel);
      if (failure is not null || string.IsNullOrEmpty(startedId))
      {
        outbound = ("inconclusive", $"outbound probe could not run: {failure}");
      }
      else
      {
        var code = await WaitForContainerExitAsync(startedId, timeoutMs * targets.Count + 10_000, cancel);
        outbound = code == EgressExitOpen
          ? ("reachable", $"a container on \"{network}\" reached {string.Join(" or ", targets.Select(t => $"{t.Host}:{t.Port}"))} directly — outbound egress is NOT filtered. {EgressRemediation}")
          : code == EgressExitBlocked
            ? ("blocked", $"raw connects from \"{network}\" to {targets.Count} public target(s) were refused or timed out")
            : ("inconclusive", $"outbound probe exited {(code.HasValue ? code.Value.ToString(CultureInfo.InvariantCulture) : "null")} — it did not complete its attempts");
      }
    }
    finally
    {
      await RemoveProbeContainerAsync(outboundName, CancellationToken.None);
    }

    if (outbound.Result == "reachable")
      return new EgressVerdict("open", outbound.Detail, EgressRemediation);

    var hostBound = await ProbeHostPortAsync(network, timeoutMs, cancel);
    if (hostBound.Result == "reachable")
      return new EgressVerdict("open", hostBound.Detail, EgressRemediation);

    if (outbound.Result == "inconclusive" || hostBound.Result == "inconclusive")
    {
      var parts = new List<string>();
      if (outbound.Result == "inconclusive") parts.Add(outbound.Detail);
      if (hostBound.Result == "inconclusive") parts.Add(hostBound.Detail);
      return new EgressVerdict(
        State: "inconclusive",
        Detail: $"egress could not be fully verified: {string.Join("; ", parts)}",
        Remediation: $"Ensure the Docker daemon is reachable and the base image (\"{baseImage}\") is present. {EgressRemediation}");
    }

    return new EgressVerdict("filtered", $"both legs denied — {outbound.Detail}; {hostBound.Detail}");
  }

  // -------------------------------------------------------------------------
  // Internal safety, network, archive, hibernation, resources
  // -------------------------------------------------------------------------

  private string ResolvePublishHostIp()
  {
    var raw = configPublishHostIp ?? env("DOCKER_PUBLISH_HOST_IP") ?? "127.0.0.1";
    var value = raw.Trim();
    if (!CodeSandboxSupport.IsStrictIp(value))
    {
      throw new ArgumentException(
        $"DOCKER_PUBLISH_HOST_IP/publishHostIp must be an IP address (got {JsonSerializer.Serialize(raw)}); " +
        "a hostname would need Docker to resolve it at bind time, when it may answer differently.");
    }
    var wildcard = value is "0.0.0.0" or "::";
    if (wildcard && env("NODE_ENV") == "production")
    {
      var ov = env("MOL_DOCKER_ALLOW_PUBLIC_BINDS");
      if (ov is not ("1" or "true"))
      {
        throw new InvalidOperationException(
          "Publishing sandbox ports on every interface (0.0.0.0/::) while NODE_ENV=production — " +
          "refusing. Bind a specific IP the front can reach, or set " +
          "MOL_DOCKER_ALLOW_PUBLIC_BINDS=1 to explicitly accept exposing every published port " +
          "of every sandbox on this daemon.");
      }
      if (!publicBindOverrideWarned)
      {
        publicBindOverrideWarned = true;
        logger?.Warn(
          "Sandbox ports bind EVERY interface (MOL_DOCKER_ALLOW_PUBLIC_BINDS accepted) — " +
          "every published port of every sandbox on this daemon is reachable from every network " +
          "it touches. Firewall the host so only the front can dial them.");
      }
    }
    return value;
  }

  private string ResolveNetwork() =>
    configNetwork ?? env("SANDBOX_DOCKER_NETWORK") ?? DefaultSandboxNetwork;

  private async Task EnsureSandboxNetworkAsync(CancellationToken cancel)
  {
    if (networkEnsured) return;
    var network = ResolveNetwork();
    if (network == "bridge")
    {
      if (env("NODE_ENV") == "production")
      {
        throw new InvalidOperationException(
          "Sandbox network \"bridge\" is forbidden in production (via SANDBOX_DOCKER_NETWORK or " +
          "config.network): the shared docker bridge has inter-container communication enabled, " +
          "so one tenant can reach another tenant's sandbox dev-server ports by IP (C1-1). Use " +
          $"the isolated default (\"{DefaultSandboxNetwork}\") or a dedicated ICC-off network.");
      }
      logger?.Warn(
        "Sandbox network is the shared docker \"bridge\" — NO cross-tenant isolation (C1-1). " +
        "Use the isolated default network (unset SANDBOX_DOCKER_NETWORK / config.network).");
      networkEnsured = true;
      return;
    }
    networkEnsured = true;
    try
    {
      await DockerApiAsync("/networks/create", "POST", new JsonObject
      {
        ["Name"] = network,
        ["Driver"] = "bridge",
        ["CheckDuplicate"] = true,
        ["Options"] = new JsonObject { ["com.docker.network.bridge.enable_icc"] = "false" }
      }, 30_000, null, cancel);
      logger?.Info("Sandbox network ready", new { network });
    }
    catch (Exception ex)
    {
      if (ex.Message.Contains("409", StringComparison.Ordinal) || ex.Message.Contains("already exists", StringComparison.OrdinalIgnoreCase))
        logger?.Debug("Sandbox network already exists", new { network });
      else
        logger?.Warn("Failed to ensure sandbox network", new { network, error = ex.Message });
    }
  }

  private void EnsureEndpointSafety()
  {
    if (endpointSafetyChecked) return;
    if (!endpointFromDockerHostEnv || !endpoint.IsTcp)
    {
      endpointSafetyChecked = true;
      return;
    }
    if (env("NODE_ENV") != "production")
    {
      endpointSafetyChecked = true;
      return;
    }
    var ov = env("MOL_DOCKER_ALLOW_PLAIN_TCP");
    if (ov is "1" or "true")
    {
      if (!plainTcpOverrideWarned)
      {
        plainTcpOverrideWarned = true;
        logger?.Warn(
          "DOCKER_HOST selects a PLAIN-TCP Docker endpoint while NODE_ENV=production — " +
          "container control traffic (incl. exec payloads) crosses the network unencrypted. " +
          "Accepted only because MOL_DOCKER_ALLOW_PLAIN_TCP is set; prefer a unix socket " +
          "or a TLS-terminating proxy.");
      }
      endpointSafetyChecked = true;
      return;
    }
    throw new InvalidOperationException(
      "DOCKER_HOST selects a plain-TCP (unencrypted, unauthenticated) Docker endpoint and " +
      "NODE_ENV=production — refusing. Set MOL_DOCKER_ALLOW_PLAIN_TCP=1 to explicitly accept " +
      "the risk, or point the provider at a unix socket / TLS-terminating proxy.");
  }

  internal static string AssertContainerId(string id)
  {
    if (!ContainerIdShape.IsMatch(id))
      throw new ArgumentException($"Invalid sandbox container id: {JsonSerializer.Serialize(id)}");
    return id;
  }

  private async Task<string?> FindContainerIdByLabelAsync(string key, string value, CancellationToken cancel)
  {
    var filters = new JsonObject
    {
      ["label"] = new JsonArray { $"{key}={value}" }
    }.ToJsonString(CodeSandboxSupport.CompactJson);
    var node = await DockerApiAsync($"/containers/json?all=true&filters={Uri.EscapeDataString(filters)}", "GET", null, 30_000, null, cancel);
    if (node is JsonArray arr && arr.Count > 0 && arr[0] is JsonObject first)
    {
      var id = CodeSandboxSupport.ReadJsonString(first["Id"]);
      return string.IsNullOrEmpty(id) ? null : id;
    }
    return null;
  }

  private static void AssertAbsoluteArchivePath(string path)
  {
    if (!path.StartsWith('/') || path.Contains("..", StringComparison.Ordinal) || path.Contains('\0'))
    {
      var preview = path.Length > 64 ? path[..64] : path;
      throw new ArgumentException(
        $"Invalid sandbox path {JsonSerializer.Serialize(preview)}: must be absolute and free of \"..\" segments");
    }
  }

  internal async Task<IAsyncEnumerable<byte[]>> ExportContainerFilesAsync(string containerId, string path, CancellationToken cancel)
  {
    AssertAbsoluteArchivePath(path);
    return await DockerDownloadAsync($"/containers/{containerId}/archive?path={Uri.EscapeDataString(path)}", TransferTimeoutMs, cancel);
  }

  internal async Task ImportContainerFilesAsync(string containerId, string path, IAsyncEnumerable<byte[]> archive, CancellationToken cancel)
  {
    AssertAbsoluteArchivePath(path);
    await DockerUploadAsync($"/containers/{containerId}/archive?path={Uri.EscapeDataString(path)}", archive, TransferTimeoutMs, cancel);
    try
    {
      var created = await DockerApiAsync($"/containers/{containerId}/exec", "POST", new JsonObject
      {
        ["Cmd"] = new JsonArray { "sh", "-c", $"chown -R --reference=/workspace {CodeSandboxSupport.ShellQuote(path)} || true" },
        ["User"] = "root",
        ["AttachStdout"] = false,
        ["AttachStderr"] = false
      }, 30_000, null, cancel) as JsonObject;
      if (CodeSandboxSupport.ReadJsonString(created?["Id"]) is { Length: > 0 } execId)
      {
        await DockerApiAsync($"/exec/{execId}/start", "POST", new JsonObject { ["Detach"] = false, ["Tty"] = false }, 30_000, null, cancel);
      }
    }
    catch
    {
      // Best-effort ownership repair.
    }
  }

  internal async Task<HibernationOutcome> HibernateContainerAsync(string containerId, CancellationToken cancel)
  {
    var fallbackReason = "this host does not support CRIU checkpoints";
    if (checkpointsSupported)
    {
      try
      {
        await DockerApiAsync($"/containers/{containerId}/checkpoints", "POST", new JsonObject
        {
          ["CheckpointID"] = CheckpointName(containerId),
          ["Exit"] = true
        }, 30_000, null, cancel);
        return new HibernationOutcome(true, "checkpoint");
      }
      catch (Exception ex)
      {
        if (CheckpointUnsupportedPattern.IsMatch(ex.Message))
        {
          checkpointsSupported = false;
          logger?.Info("CRIU checkpoints are not available on this host — hibernating by stopping from now on", new { containerId, error = ex.Message });
        }
        else
        {
          logger?.Warn("Checkpoint failed — falling back to stopping the sandbox", new { containerId, error = ex.Message });
          fallbackReason = $"checkpoint failed: {ex.Message}";
        }
      }
    }
    await DockerApiAsync($"/containers/{containerId}/stop", "POST", null, 30_000, null, cancel);
    return new HibernationOutcome(false, "stop", fallbackReason);
  }

  internal async Task<HibernationOutcome> ResumeContainerAsync(string containerId, CancellationToken cancel)
  {
    var name = CheckpointName(containerId);
    if (checkpointsSupported)
    {
      try
      {
        await DockerApiAsync($"/containers/{containerId}/start?checkpoint={Uri.EscapeDataString(name)}", "POST", null, 120_000, null, cancel);
        try
        {
          await DockerApiAsync($"/containers/{containerId}/checkpoints/{name}", "DELETE", null, 30_000, null, cancel);
        }
        catch (Exception ex)
        {
          logger?.Warn("Could not delete a consumed checkpoint — the next resume may restore stale state", new { containerId, error = ex.Message });
        }
        return new HibernationOutcome(true, "restore");
      }
      catch (Exception ex)
      {
        if (CheckpointUnsupportedPattern.IsMatch(ex.Message))
          checkpointsSupported = false;
        else if (!Regex.IsMatch(ex.Message, @"no such (checkpoint|file)|does not exist|not found|\b404\b", RegexOptions.IgnoreCase))
          logger?.Warn("Checkpoint restore failed — starting the sandbox cold instead", new { containerId, error = ex.Message });
      }
    }
    await DockerApiAsync($"/containers/{containerId}/start", "POST", null, 120_000, null, cancel);
    return new HibernationOutcome(
      false,
      "start",
      "started from a stopped state — no process tree was restored, so anything launched inside the sandbox must be relaunched");
  }

  internal async Task UpdateContainerResourcesAsync(string containerId, SandboxResources resources, CancellationToken cancel)
  {
    if (resources.DiskMB is not null)
    {
      throw new InvalidOperationException(
        "The Docker sandbox provider cannot cap a container or volume size portably " +
        "(it needs a specific storage driver, e.g. overlay2 on xfs with pquota, and " +
        "errors on the common overlay2/ext4 host), so `diskMB` cannot be applied. " +
        "Cap disk at the host or volume level instead.");
    }

    var update = new JsonObject();
    if (resources.Cpu is not null) update["NanoCPUs"] = (long)Math.Round(resources.Cpu.Value * 1e9);
    if (resources.MemoryMB is not null)
    {
      var memoryBytes = (long)Math.Round(resources.MemoryMB.Value * 1024.0 * 1024.0);
      update["Memory"] = memoryBytes;
      update["MemorySwap"] = memoryBytes * 2;
    }
    if (resources.PidsLimit is not null) update["PidsLimit"] = resources.PidsLimit.Value;
    if (update.Count == 0) return;

    await DockerApiAsync($"/containers/{containerId}/update", "POST", update, 30_000, null, cancel);
  }

  // -------------------------------------------------------------------------
  // Wire transport (Unix socket / TCP HTTP + injectable overrides)
  // -------------------------------------------------------------------------

  private static HttpClient CreateHttpClient(DockerEndpoint ep)
  {
    SocketsHttpHandler handler;
    if (ep.IsSocket)
    {
      var socketPath = ep.SocketPath!;
      handler = new SocketsHttpHandler
      {
        AllowAutoRedirect = false,
        UseCookies = false,
        ConnectCallback = async (_, ct) =>
        {
          var sock = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
          try
          {
            await sock.ConnectAsync(new UnixDomainSocketEndPoint(socketPath), ct);
            return new NetworkStream(sock, ownsSocket: true);
          }
          catch
          {
            sock.Dispose();
            throw;
          }
        }
      };
    }
    else
    {
      handler = new SocketsHttpHandler
      {
        AllowAutoRedirect = false,
        UseCookies = false
      };
    }
    return new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
  }

  private string BuildEndpointUrl(string path) =>
    endpoint.IsSocket
      ? $"http://docker/v1.44{path}"
      : $"http://{endpoint.Host}:{endpoint.Port}/v1.44{path}";

  private DockerApiException BuildApiError(string method, string path, int status, string errorText) =>
    new(
      CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.docker.error.apiError",
        new Dictionary<string, string>
        {
          ["method"] = method,
          ["path"] = path,
          ["status"] = status.ToString(CultureInfo.InvariantCulture),
          ["error"] = errorText
        },
        "Docker API {{method}} {{path}}: {{status}} {{error}}"),
      status);

  internal async Task<JsonNode?> DockerApiAsync(
    string path,
    string method,
    JsonNode? body,
    int timeoutMs,
    IReadOnlyDictionary<string, string>? headers,
    CancellationToken cancel)
  {
    EnsureEndpointSafety();
    if (customTransport?.RequestAsync is not null)
      return await customTransport.RequestAsync(path, method, body, timeoutMs, headers, cancel);

    using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    cts.CancelAfter(timeoutMs);
    using var req = new HttpRequestMessage(new HttpMethod(method), BuildEndpointUrl(path));
    if (endpoint.IsSocket) req.Headers.Host = "docker";
    if (headers is not null)
    {
      foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
    }
    if (body is not null)
    {
      var bytes = Encoding.UTF8.GetBytes(body.ToJsonString(CodeSandboxSupport.CompactJson));
      req.Content = new ByteArrayContent(bytes);
      req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
    }

    HttpResponseMessage res;
    try
    {
      res = await httpClient.Value.SendAsync(req, cts.Token);
    }
    catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
    {
      throw new TimeoutException($"Docker API timeout: {method} {path}");
    }
    using (res)
    {
      var text = await res.Content.ReadAsStringAsync(cts.Token);
      var status = (int)res.StatusCode;
      if (status >= 400) throw BuildApiError(method, path, status, text);
      try { return JsonNode.Parse(text); }
      catch (JsonException) { return JsonValue.Create(text); }
    }
  }

  internal async Task<byte[]> DockerApiRawAsync(string path, string method, JsonNode? body, CancellationToken cancel)
  {
    EnsureEndpointSafety();
    if (customTransport?.RawAsync is not null)
      return await customTransport.RawAsync(path, method, body, cancel);

    using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    cts.CancelAfter(600_000);
    using var req = new HttpRequestMessage(new HttpMethod(method), BuildEndpointUrl(path));
    if (endpoint.IsSocket) req.Headers.Host = "docker";
    if (body is not null)
    {
      var bytes = Encoding.UTF8.GetBytes(body.ToJsonString(CodeSandboxSupport.CompactJson));
      req.Content = new ByteArrayContent(bytes);
      req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
    }

    HttpResponseMessage res;
    try
    {
      res = await httpClient.Value.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    }
    catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
    {
      throw new TimeoutException($"Docker exec timeout: {method} {path}");
    }
    using (res)
    {
      using var ms = new MemoryStream();
      await using var stream = await res.Content.ReadAsStreamAsync(cts.Token);
      var buf = new byte[16_384];
      var total = 0;
      while (true)
      {
        var read = await stream.ReadAsync(buf, cts.Token);
        if (read == 0) break;
        total += read;
        if (total > MaxRawResponseBytes)
          throw new InvalidOperationException($"Docker exec output exceeded {MaxRawResponseBytes / (1024 * 1024)}MB limit");
        ms.Write(buf, 0, read);
      }
      var raw = ms.ToArray();
      var status = (int)res.StatusCode;
      if (status >= 400) throw BuildApiError(method, path, status, Encoding.UTF8.GetString(raw));
      return raw;
    }
  }

  internal async Task<IAsyncEnumerable<byte[]>> DockerDownloadAsync(string path, int timeoutMs, CancellationToken cancel)
  {
    EnsureEndpointSafety();
    if (customTransport?.DownloadAsync is not null)
      return await customTransport.DownloadAsync(path, timeoutMs, cancel);

    var cts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    cts.CancelAfter(timeoutMs);
    using var req = new HttpRequestMessage(HttpMethod.Get, BuildEndpointUrl(path));
    if (endpoint.IsSocket) req.Headers.Host = "docker";

    HttpResponseMessage res;
    try
    {
      res = await httpClient.Value.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    }
    catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
    {
      cts.Dispose();
      throw new TimeoutException($"Docker API timeout: GET {path}");
    }
    catch
    {
      cts.Dispose();
      throw;
    }

    var status = (int)res.StatusCode;
    if (status >= 400)
    {
      var text = await res.Content.ReadAsStringAsync(cts.Token);
      res.Dispose();
      cts.Dispose();
      throw BuildApiError("GET", path, status, text);
    }

    return StreamResponseBodyAsync(res, cts);

    static async IAsyncEnumerable<byte[]> StreamResponseBodyAsync(
      HttpResponseMessage response,
      CancellationTokenSource timeoutCts,
      [EnumeratorCancellation] CancellationToken ct = default)
    {
      using var linked = CancellationTokenSource.CreateLinkedTokenSource(timeoutCts.Token, ct);
      try
      {
        await using var stream = await response.Content.ReadAsStreamAsync(linked.Token);
        var buf = new byte[65_536];
        while (true)
        {
          var read = await stream.ReadAsync(buf, linked.Token);
          if (read == 0) break;
          var chunk = new byte[read];
          Buffer.BlockCopy(buf, 0, chunk, 0, read);
          yield return chunk;
        }
      }
      finally
      {
        response.Dispose();
        timeoutCts.Dispose();
      }
    }
  }

  internal async Task DockerUploadAsync(string path, IAsyncEnumerable<byte[]> body, int timeoutMs, CancellationToken cancel)
  {
    EnsureEndpointSafety();
    if (customTransport?.UploadAsync is not null)
    {
      await customTransport.UploadAsync(path, body, timeoutMs, cancel);
      return;
    }

    using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    cts.CancelAfter(timeoutMs);
    using var ms = new MemoryStream();
    await foreach (var chunk in body.WithCancellation(cts.Token))
    {
      if (chunk.Length > 0) ms.Write(chunk, 0, chunk.Length);
    }
    using var req = new HttpRequestMessage(HttpMethod.Put, BuildEndpointUrl(path));
    if (endpoint.IsSocket) req.Headers.Host = "docker";
    req.Content = new ByteArrayContent(ms.ToArray());
    req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/x-tar");

    HttpResponseMessage res;
    try
    {
      res = await httpClient.Value.SendAsync(req, cts.Token);
    }
    catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
    {
      throw new TimeoutException($"Docker API timeout: PUT {path}");
    }
    using (res)
    {
      var text = await res.Content.ReadAsStringAsync(cts.Token);
      var status = (int)res.StatusCode;
      if (status >= 400) throw BuildApiError("PUT", path, status, text);
    }
  }

  internal async Task<IDockerUpgradeStream> DockerExecUpgradeAsync(string execId, bool tty, CancellationToken cancel)
  {
    EnsureEndpointSafety();
    if (customTransport?.ExecUpgradeAsync is not null)
      return await customTransport.ExecUpgradeAsync(execId, tty, cancel);

    Socket sock;
    if (endpoint.IsSocket)
    {
      sock = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
      try { await sock.ConnectAsync(new UnixDomainSocketEndPoint(endpoint.SocketPath!), cancel); }
      catch { sock.Dispose(); throw; }
    }
    else
    {
      sock = new Socket(SocketType.Stream, ProtocolType.Tcp);
      try { await sock.ConnectAsync(endpoint.Host!, endpoint.Port, cancel); }
      catch { sock.Dispose(); throw; }
    }

    var netStream = new NetworkStream(sock, ownsSocket: true);
    try
    {
      var payload = new JsonObject { ["Detach"] = false, ["Tty"] = tty }.ToJsonString(CodeSandboxSupport.CompactJson);
      var payloadBytes = Encoding.UTF8.GetBytes(payload);
      var hostHeader = endpoint.IsSocket ? "docker" : $"{endpoint.Host}:{endpoint.Port}";
      var requestText =
        $"POST /v1.44/exec/{execId}/start HTTP/1.1\r\n" +
        $"Host: {hostHeader}\r\n" +
        "Content-Type: application/json\r\n" +
        $"Content-Length: {payloadBytes.Length}\r\n" +
        "Connection: Upgrade\r\n" +
        "Upgrade: tcp\r\n\r\n";
      var headerBytes = Encoding.ASCII.GetBytes(requestText);
      await netStream.WriteAsync(headerBytes, cancel);
      await netStream.WriteAsync(payloadBytes, cancel);
      await netStream.FlushAsync(cancel);

      using var headerBuf = new MemoryStream();
      var single = new byte[1024];
      var headerEnd = -1;
      while (headerEnd < 0)
      {
        var n = await netStream.ReadAsync(single, cancel);
        if (n == 0) throw new IOException("Docker exec upgrade closed before HTTP response headers");
        headerBuf.Write(single, 0, n);
        var arr = headerBuf.ToArray();
        for (var i = 0; i <= arr.Length - 4; i++)
        {
          if (arr[i] == '\r' && arr[i + 1] == '\n' && arr[i + 2] == '\r' && arr[i + 3] == '\n')
          {
            headerEnd = i;
            break;
          }
        }
        if (headerBuf.Length > 65_536) throw new InvalidOperationException("Docker upgrade response header too large");
      }

      var all = headerBuf.ToArray();
      var statusLine = Encoding.ASCII.GetString(all, 0, headerEnd).Split("\r\n")[0];
      var statusParts = statusLine.Split(' ', StringSplitOptions.RemoveEmptyEntries);
      var statusCode = statusParts.Length >= 2 && int.TryParse(statusParts[1], NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) ? parsed : 0;
      if (statusCode != 101)
      {
        netStream.Dispose();
        throw new InvalidOperationException($"Expected 101 upgrade, got {statusCode}");
      }
      var headStart = headerEnd + 4;
      var head = headStart < all.Length ? all[headStart..] : [];
      return new SocketDockerUpgradeStream(netStream, head);
    }
    catch
    {
      netStream.Dispose();
      throw;
    }
  }

  private DockerCodeSandbox BuildSandbox(string containerId, string projectId, string initialStatus)
  {
    AssertContainerId(containerId);
    return new DockerCodeSandbox(this, containerId, projectId, initialStatus);
  }

  // Explicit IAgentSandboxProvider bridge
  async Task<IAgentSandbox> IAgentSandboxProvider.CreateAsync(AgentSandboxConfig config, CancellationToken cancel)
  {
    var sbx = await CreateAsync(new SandboxConfig(ProjectId: config.ProjectId, Env: config.Env, Labels: config.Labels), cancel);
    return (IAgentSandbox)sbx;
  }

  private sealed class DockerCodeSandbox :
    ICodeSandbox,
    ISpawnCapableSandbox,
    IHibernatableSandbox,
    IResourceAdjustableSandbox,
    IArchiveExportSandbox,
    IArchiveImportSandbox,
    IAgentSandbox
  {
    private readonly DockerCodeSandboxProvider provider;
    private readonly string containerId;
    public string Id => containerId;
    public string Status { get; private set; }
    public string PreviewUrl { get; }

    public DockerCodeSandbox(DockerCodeSandboxProvider provider, string containerId, string projectId, string initialStatus)
    {
      _ = projectId;
      this.provider = provider;
      this.containerId = containerId;
      Status = initialStatus;
      PreviewUrl = GetPreviewUrl();
    }

    public async Task StartAsync(CancellationToken cancel = default)
    {
      await provider.DockerApiAsync($"/containers/{containerId}/start", "POST", null, 120_000, null, cancel);
      Status = "running";
    }

    public async Task StopAsync(CancellationToken cancel = default)
    {
      await provider.DockerApiAsync($"/containers/{containerId}/stop", "POST", null, 30_000, null, cancel);
      Status = "stopped";
    }

    public async Task SleepAsync(CancellationToken cancel = default)
    {
      await provider.DockerApiAsync($"/containers/{containerId}/stop", "POST", null, 30_000, null, cancel);
      Status = "sleeping";
    }

    public async Task WakeAsync(CancellationToken cancel = default)
    {
      await provider.DockerApiAsync($"/containers/{containerId}/start", "POST", null, 120_000, null, cancel);
      Status = "running";
    }

    public async Task<SandboxExecResult> ExecAsync(string command, SandboxExecOptions? opts = null, CancellationToken cancel = default)
    {
      var timeoutMs = opts?.Timeout;
      var wrappedCommand = timeoutMs.HasValue
        ? $"timeout {(int)Math.Ceiling(timeoutMs.Value / 1000.0)} sh -c {CodeSandboxSupport.ShellQuote(command)}"
        : command;

      async Task<SandboxExecResult> AttemptAsync()
      {
        var execBody = new JsonObject
        {
          ["Cmd"] = new JsonArray { "sh", "-c", wrappedCommand },
          ["AttachStdout"] = true,
          ["AttachStderr"] = true,
          ["WorkingDir"] = opts?.Cwd ?? "/workspace"
        };
        if (opts?.Env is not null)
        {
          var envArr = new JsonArray();
          foreach (var (k, v) in opts.Env) envArr.Add($"{k}={v}");
          execBody["Env"] = envArr;
        }

        var execCreate = await provider.DockerApiAsync($"/containers/{containerId}/exec", "POST", execBody, 30_000, null, cancel) as JsonObject;
        var execId = CodeSandboxSupport.ReadJsonString(execCreate?["Id"]) ?? "";
        var rawBuf = await provider.DockerApiRawAsync($"/exec/{execId}/start", "POST", new JsonObject { ["Detach"] = false, ["Tty"] = false }, cancel);

        using var stdoutMs = new MemoryStream();
        using var stderrMs = new MemoryStream();
        var offset = 0;
        while (offset + 8 <= rawBuf.Length)
        {
          var streamType = rawBuf[offset];
          var frameSize = (int)BinaryPrimitives.ReadUInt32BigEndian(rawBuf.AsSpan(offset + 4, 4));
          offset += 8;
          var end = Math.Min(offset + frameSize, rawBuf.Length);
          if (streamType == 2) stderrMs.Write(rawBuf, offset, end - offset);
          else stdoutMs.Write(rawBuf, offset, end - offset);
          offset = end;
        }

        async Task<(int? ExitCode, bool Running)> InspectExecAsync()
        {
          var inspected = await provider.DockerApiAsync($"/exec/{execId}/json", "GET", null, 30_000, null, cancel) as JsonObject;
          return (
            CodeSandboxSupport.ReadJsonInt32(inspected?["ExitCode"]),
            CodeSandboxSupport.ReadJsonBool(inspected?["Running"]) == true);
        }

        var inspectRes = await InspectExecAsync();
        if (inspectRes.Running)
        {
          var deadline = DateTimeOffset.UtcNow.AddMilliseconds(timeoutMs.HasValue ? timeoutMs.Value + 30_000 : 600_000);
          while (inspectRes.Running && DateTimeOffset.UtcNow < deadline)
          {
            await provider.sleepAsync(2_000, cancel);
            inspectRes = await InspectExecAsync();
          }
        }

        return new SandboxExecResult(
          Encoding.UTF8.GetString(stdoutMs.ToArray()),
          Encoding.UTF8.GetString(stderrMs.ToArray()),
          inspectRes.ExitCode ?? -1);
      }

      try
      {
        return await AttemptAsync();
      }
      catch (Exception ex) when (Regex.IsMatch(ex.Message, @"is not running|\b409\b"))
      {
        try
        {
          await provider.DockerApiAsync($"/containers/{containerId}/start", "POST", null, 120_000, null, cancel);
        }
        catch
        {
          // 304 or genuine start failure; retry surfaces the real error.
        }
        return await AttemptAsync();
      }
    }

    public async Task<string> ReadFileAsync(string path, CancellationToken cancel = default)
    {
      var result = await ExecAsync($"cat {CodeSandboxSupport.ShellQuote(path)}", null, cancel);
      if (result.ExitCode != 0)
      {
        throw new IOException(CodeSandboxSupport.Translate(
          provider.translator,
          "codeSandbox.docker.error.readFailed",
          new Dictionary<string, string> { ["path"] = path, ["error"] = result.Stderr },
          "Failed to read {{path}}: {{error}}"));
      }
      return result.Stdout;
    }

    public async Task WriteFileAsync(string path, string content, CancellationToken cancel = default)
    {
      var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(content));
      var qp = CodeSandboxSupport.ShellQuote(path);
      void FailIfError(SandboxExecResult res)
      {
        if (res.ExitCode != 0)
        {
          throw new IOException(CodeSandboxSupport.Translate(
            provider.translator,
            "codeSandbox.docker.error.writeFailed",
            new Dictionary<string, string> { ["path"] = path, ["error"] = res.Stderr },
            "Failed to write {{path}}: {{error}}"));
        }
      }

      const int chunk = 60_000;
      var firstLen = Math.Min(chunk, b64.Length);
      FailIfError(await ExecAsync($"mkdir -p \"$(dirname {qp})\" && echo {CodeSandboxSupport.ShellQuote(b64[..firstLen])} | base64 -d > {qp}", null, cancel));
      for (var i = chunk; i < b64.Length; i += chunk)
      {
        var slice = b64.Substring(i, Math.Min(chunk, b64.Length - i));
        FailIfError(await ExecAsync($"echo {CodeSandboxSupport.ShellQuote(slice)} | base64 -d >> {qp}", null, cancel));
      }
    }

    public async Task<IReadOnlyList<SandboxDirEntry>> ReadDirAsync(string path, CancellationToken cancel = default)
    {
      var dirPath = path.EndsWith('/') ? path : $"{path}/";
      var result = await ExecAsync($"ls -la --time-style=+%s {CodeSandboxSupport.ShellQuote(dirPath)}", null, cancel);
      if (result.ExitCode != 0)
      {
        throw new IOException(CodeSandboxSupport.Translate(
          provider.translator,
          "codeSandbox.docker.error.readDirFailed",
          new Dictionary<string, string> { ["path"] = path, ["error"] = result.Stderr },
          "Failed to list {{path}}: {{error}}"));
      }
      return CodeSandboxSupport.ParseLsLaOutput(result.Stdout, includeSizeForDirs: false);
    }

    public async Task DeleteFileAsync(string path, CancellationToken cancel = default)
    {
      var result = await ExecAsync($"rm -rf {CodeSandboxSupport.ShellQuote(path)}", null, cancel);
      if (result.ExitCode != 0)
      {
        throw new IOException(CodeSandboxSupport.Translate(
          provider.translator,
          "codeSandbox.docker.error.deleteFailed",
          new Dictionary<string, string> { ["path"] = path, ["error"] = result.Stderr },
          "Failed to delete {{path}}: {{error}}"));
      }
    }

    public string GetPreviewUrl(int? port = null) =>
      provider.previewUrlTemplate.Replace("{port}", (port ?? 5173).ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal);

    public async Task<ISandboxSpawnHandle> SpawnAsync(string command, SandboxSpawnOptions? opts = null, CancellationToken cancel = default)
    {
      var tty = opts?.Pty is not null;
      var execBody = new JsonObject
      {
        ["Cmd"] = new JsonArray { "sh", "-c", command },
        ["AttachStdin"] = true,
        ["AttachStdout"] = true,
        ["AttachStderr"] = true,
        ["Tty"] = tty,
        ["WorkingDir"] = opts?.Cwd ?? "/workspace"
      };
      if (opts?.Pty is not null)
        execBody["ConsoleSize"] = new JsonArray { opts.Pty.Rows, opts.Pty.Cols };
      if (opts?.Env is not null)
      {
        var envArr = new JsonArray();
        foreach (var (k, v) in opts.Env) envArr.Add($"{k}={v}");
        execBody["Env"] = envArr;
      }

      var execCreate = await provider.DockerApiAsync($"/containers/{containerId}/exec", "POST", execBody, 30_000, null, cancel) as JsonObject;
      var execId = CodeSandboxSupport.ReadJsonString(execCreate?["Id"]) ?? "";
      var stream = await provider.DockerExecUpgradeAsync(execId, tty, cancel);
      return new DockerSpawnHandle(provider, containerId, execId, tty, stream);
    }

    public async Task<HibernationOutcome> HibernateAsync(CancellationToken cancel = default)
    {
      var outcome = await provider.HibernateContainerAsync(containerId, cancel);
      Status = "sleeping";
      return outcome;
    }

    public async Task<HibernationOutcome> ResumeAsync(CancellationToken cancel = default)
    {
      var outcome = await provider.ResumeContainerAsync(containerId, cancel);
      Status = "running";
      return outcome;
    }

    public Task SetResourcesAsync(SandboxResources resources, CancellationToken cancel = default) =>
      provider.UpdateContainerResourcesAsync(containerId, resources, cancel);

    public Task<IAsyncEnumerable<byte[]>> ExportFilesAsync(string path, CancellationToken cancel = default) =>
      provider.ExportContainerFilesAsync(containerId, path, cancel);

    public Task ImportFilesAsync(string path, IAsyncEnumerable<byte[]> archive, CancellationToken cancel = default) =>
      provider.ImportContainerFilesAsync(containerId, path, archive, cancel);

    public Action OnFileChange(Action<FileChangeEvent> cb)
    {
      _ = cb;
      return static () => { };
    }

    async Task<AgentExecResult> IAgentSandbox.ExecAsync(string command, AgentExecOptions? options, CancellationToken cancel)
    {
      var res = await ExecAsync(command, options is null ? null : new SandboxExecOptions(options.Cwd, options.Timeout, options.Env), cancel);
      return new AgentExecResult(res.Stdout, res.Stderr, res.ExitCode);
    }
  }

  private sealed class DockerSpawnHandle : ISandboxSpawnHandle
  {
    private readonly DockerCodeSandboxProvider provider;
    private readonly string containerId;
    private readonly string execId;
    private readonly bool tty;
    private readonly IDockerUpgradeStream stream;
    private readonly DockerMuxParser parser = new();
    private readonly List<Action<string>> ttyListeners = [];
    private readonly Lock gate = new();
    private Action? closeCb;
    private bool closed;
    private bool killRequested;
    private int exitWatching;

    public bool SupportsResize => tty;

    public DockerSpawnHandle(DockerCodeSandboxProvider provider, string containerId, string execId, bool tty, IDockerUpgradeStream stream)
    {
      this.provider = provider;
      this.containerId = containerId;
      this.execId = execId;
      this.tty = tty;
      this.stream = stream;
      _ = Task.Run(ReadLoopAsync);
    }

    private async Task ReadLoopAsync()
    {
      var buf = new byte[8192];
      try
      {
        while (!stream.IsClosed)
        {
          var n = await stream.ReadAsync(buf);
          if (n <= 0) break;
          if (tty)
          {
            var text = Encoding.UTF8.GetString(buf, 0, n);
            Action<string>[] snapshot;
            lock (gate) snapshot = [.. ttyListeners];
            foreach (var cb in snapshot) cb(text);
          }
          else
          {
            try { parser.Feed(buf.AsSpan(0, n)); }
            catch
            {
              stream.Destroy();
              break;
            }
          }
        }
      }
      catch
      {
        // Socket error or close handled below.
      }
      finally
      {
        parser.Clear();
        StartExitWatch();
      }
    }

    private void FireClose()
    {
      Action? cb;
      lock (gate)
      {
        if (closed) return;
        closed = true;
        cb = closeCb;
      }
      cb?.Invoke();
    }

    private void StartExitWatch()
    {
      if (Interlocked.Exchange(ref exitWatching, 1) != 0) return;
      _ = Task.Run(async () =>
      {
        while (true)
        {
          lock (gate) { if (closed) return; }
          try
          {
            var inspected = await provider.DockerApiAsync($"/exec/{execId}/json", "GET", null, 30_000, null, CancellationToken.None) as JsonObject;
            if (CodeSandboxSupport.ReadJsonBool(inspected?["Running"]) == false)
            {
              FireClose();
              return;
            }
          }
          catch
          {
            // Keep watching until exit observed.
          }
          await provider.sleepAsync(25, CancellationToken.None);
        }
      });
    }

    public void Write(string data)
    {
      if (!stream.IsClosed) stream.Write(data);
    }

    public void OnStdout(Action<string> cb)
    {
      if (tty) { lock (gate) ttyListeners.Add(cb); }
      else parser.OnStdout(cb);
    }

    public void OnStderr(Action<string> cb)
    {
      if (!tty) parser.OnStderr(cb);
    }

    public void OnClose(Action cb)
    {
      bool alreadyClosed;
      lock (gate)
      {
        closeCb = cb;
        alreadyClosed = closed;
      }
      if (alreadyClosed) cb();
    }

    public void Kill()
    {
      lock (gate)
      {
        if (killRequested) return;
        killRequested = true;
      }
      _ = Task.Run(async () =>
      {
        try
        {
          var inspected = await provider.DockerApiAsync($"/exec/{execId}/json", "GET", null, 30_000, null, CancellationToken.None) as JsonObject;
          if (CodeSandboxSupport.ReadJsonBool(inspected?["Running"]) != false)
          {
            var pid = CodeSandboxSupport.ReadJsonInt32(inspected?["Pid"]);
            if (!pid.HasValue || pid.Value <= 0)
              throw new InvalidOperationException("Docker exec inspect returned no running process id");
            var killer = await provider.DockerApiAsync($"/containers/{containerId}/exec", "POST", new JsonObject
            {
              ["Cmd"] = new JsonArray { "sh", "-c", $"kill -KILL {pid.Value}" },
              ["AttachStdin"] = false,
              ["AttachStdout"] = false,
              ["AttachStderr"] = false,
              ["Tty"] = false
            }, 30_000, null, CancellationToken.None) as JsonObject;
            var killerId = CodeSandboxSupport.ReadJsonString(killer?["Id"]);
            if (string.IsNullOrEmpty(killerId))
              throw new InvalidOperationException("Docker did not create the exec kill command");
            await provider.DockerApiAsync($"/exec/{killerId}/start", "POST", new JsonObject { ["Detach"] = false, ["Tty"] = false }, 30_000, null, CancellationToken.None);
          }
        }
        catch (Exception ex)
        {
          provider.logger?.Debug("Spawn remote kill failed", new { error = ex.Message });
        }
        finally
        {
          stream.Destroy();
          StartExitWatch();
        }
      });
    }

    public void Resize(SandboxPtySize size)
    {
      if (!tty) return;
      var h = Math.Max(1, size.Rows);
      var w = Math.Max(1, size.Cols);
      _ = Task.Run(async () =>
      {
        try
        {
          await provider.DockerApiAsync($"/exec/{execId}/resize?h={h}&w={w}", "POST", null, 30_000, null, CancellationToken.None);
        }
        catch (Exception ex)
        {
          provider.logger?.Debug("Spawn resize failed", new { error = ex.Message });
        }
      });
    }
  }
}

// ============================================================================
// 2. E2B Code Sandbox Provider (@molecule/api-code-sandbox-e2b 1.4.6)
// ============================================================================

public interface IE2bReadHandleStore
{
  Task<string?> GetAsync(string id, CancellationToken cancel = default);
  Task SetAsync(string id, string serialized, CancellationToken cancel = default);
}

public sealed record E2bCodeSandboxConfig(
  string? ApiKey = null,
  string? TemplateId = null,
  int? DefaultPreviewPort = null,
  int? DefaultTimeoutMs = null,
  IReadOnlyList<string>? DefaultAllowOut = null,
  IE2bReadHandleStore? ReadHandleStore = null,
  string? BaseUrl = null,
  string? SandboxDomain = null,
  string? GuestBaseUrl = null,
  int? SettleProbeMs = null,
  int? ExitReportGraceMs = null,
  int? SnapshotWaitMs = null);

public sealed class E2bSandboxNotFoundException(string message, Exception? inner = null) : Exception(message, inner);

public sealed class E2bFileNotFoundException(string message, Exception? inner = null) : IOException(message, inner)
{
  public string Code => "ENOENT";
}

public sealed class E2bCommandExitException(SandboxExecResult result, string? message = null)
  : Exception(message ?? $"Command exited with code {result.ExitCode}")
{
  public SandboxExecResult Result { get; } = result;
}

public sealed record E2bCommandRunOptions(
  string? Cwd = null,
  int? TimeoutMs = null,
  IReadOnlyDictionary<string, string>? Envs = null,
  bool Background = false,
  bool Stdin = false,
  Action<string>? OnStdout = null,
  Action<string>? OnStderr = null);

public sealed record E2bPtyCreateOptions(
  int Cols,
  int Rows,
  Action<byte[]> OnData,
  string? Cwd = null,
  IReadOnlyDictionary<string, string>? Envs = null,
  int? TimeoutMs = null);

public sealed record E2bNetworkUpdateOptions(
  IReadOnlyList<string>? AllowOut = null,
  IReadOnlyList<string>? DenyOut = null);

public sealed record E2bVolumeMount(string Name, string Path);

public sealed record E2bSandboxLifecycle(bool? AutoResume = null);

public sealed record E2bSandboxInfo(
  string SandboxId,
  E2bSandboxLifecycle? Lifecycle = null,
  string? TemplateId = null,
  string? State = null,
  IReadOnlyDictionary<string, string>? Metadata = null,
  string? StartedAt = null,
  string? EndAt = null,
  IReadOnlyList<E2bVolumeMount>? VolumeMounts = null);

public sealed record E2bSandboxListItem(
  string SandboxId,
  string? State = null,
  string? Name = null,
  IReadOnlyList<E2bVolumeMount>? VolumeMounts = null);

public sealed record E2bVolume(string Name, string VolumeId);

public sealed record E2bSnapshot(string SnapshotId, IReadOnlyList<string>? Names = null);

public sealed record E2bPassiveReadHandle(string SandboxId, Func<string, CancellationToken, Task<byte[]>> ReadFileAsync);

public interface IE2bCommandHandle
{
  int Pid { get; }
  string? Stdout { get; }
  string? Stderr { get; }
  int? ExitCode { get; }
  Task<SandboxExecResult> WaitAsync(CancellationToken cancel = default);
  Task SendStdinAsync(string data, CancellationToken cancel = default);
  Task<bool> KillAsync(CancellationToken cancel = default);
  Task DisconnectAsync(CancellationToken cancel = default) => Task.CompletedTask;
}

public interface IE2bPty
{
  Task<IE2bCommandHandle> CreateAsync(E2bPtyCreateOptions opts, CancellationToken cancel = default);
  Task SendInputAsync(int pid, byte[] data, CancellationToken cancel = default);
  Task ResizeAsync(int pid, SandboxPtySize size, CancellationToken cancel = default);
  Task<bool> KillAsync(int pid, CancellationToken cancel = default);
}

public interface IE2bSandboxHandle
{
  string SandboxId { get; }
  string? ReadDescriptor() => null;
  IE2bPty? Pty => null;
  bool SupportsPause => true;
  bool SupportsDownloadUrl => false;
  bool SupportsUpdateNetwork => true;

  Task<IE2bCommandHandle> RunCommandBackgroundAsync(string cmd, E2bCommandRunOptions opts, CancellationToken cancel = default);
  Task<SandboxExecResult> RunCommandAsync(string cmd, E2bCommandRunOptions? opts = null, CancellationToken cancel = default);
  Task<string> ReadFileAsync(string path, CancellationToken cancel = default);
  Task<byte[]> ReadFileBytesAsync(string path, int? requestTimeoutMs = null, CancellationToken cancel = default);
  Task WriteFileAsync(string path, string content, CancellationToken cancel = default);
  Task WriteFileBytesAsync(string path, byte[] data, CancellationToken cancel = default);
  Task RemoveFileAsync(string path, CancellationToken cancel = default);
  Task<string> GetDownloadUrlAsync(string path, int useSignatureExpirationSeconds, CancellationToken cancel = default) =>
    throw new NotSupportedException("expiring file downloads unavailable");
  string GetHost(int port);
  Task SetTimeoutAsync(int ms, CancellationToken cancel = default);
  Task KillAsync(CancellationToken cancel = default);
  Task<bool> PauseAsync(CancellationToken cancel = default);
  Task<bool> IsRunningAsync(CancellationToken cancel = default);
  Task UpdateNetworkAsync(E2bNetworkUpdateOptions opts, CancellationToken cancel = default);
}

public sealed record E2bCreateSandboxRequest(
  string TemplateId,
  int TimeoutMs,
  IReadOnlyDictionary<string, string> Envs,
  IReadOnlyDictionary<string, string> Metadata,
  string OnTimeout,
  bool KeepMemory,
  bool AutoResume,
  IReadOnlyDictionary<string, string>? VolumeMounts = null);

public interface IE2bSandboxClient
{
  bool SupportsGetInfo => true;
  bool SupportsKillById => true;
  bool SupportsVolumes => true;
  bool SupportsSnapshots => true;
  bool SupportsReadHandle => false;

  Task<IE2bSandboxHandle> CreateAsync(E2bCreateSandboxRequest request, CancellationToken cancel = default);
  Task<IE2bSandboxHandle> ConnectAsync(string sandboxId, int? timeoutMs = null, CancellationToken cancel = default);
  E2bPassiveReadHandle ReadHandle(string serialized) => throw new NotSupportedException();
  Task<IReadOnlyList<E2bSandboxListItem>> ListAsync(CancellationToken cancel = default);
  Task<bool> KillAsync(string sandboxId, CancellationToken cancel = default);
  Task<E2bSandboxInfo> GetInfoAsync(string sandboxId, CancellationToken cancel = default);
  Task<E2bVolume> CreateVolumeAsync(string name, CancellationToken cancel = default);
  Task<IReadOnlyList<E2bVolume>> ListVolumesAsync(CancellationToken cancel = default);
  Task<bool> DestroyVolumeAsync(string volumeId, CancellationToken cancel = default);
  Task<E2bSnapshot> CreateSnapshotAsync(string sandboxId, string name, CancellationToken cancel = default);
  Task<IReadOnlyList<E2bSnapshot>> ListSnapshotsAsync(string? name = null, int? limit = null, CancellationToken cancel = default);
  Task<bool> DeleteSnapshotAsync(string snapshotId, CancellationToken cancel = default);
  bool IsNotFound(Exception error) => error is E2bSandboxNotFoundException;
  bool IsFileNotFound(Exception error) => error is E2bFileNotFoundException;
}

public sealed class E2bSnapshotGate(int snapshotWaitMs = 60_000)
{
  private readonly Lock gate = new();
  private readonly Dictionary<string, Task> inFlight = new(StringComparer.Ordinal);
  private readonly HashSet<HashSet<string>> listingSnapshots = [];

  public Task SnapshotsSettledAsync(string sandboxId) =>
    AfterSnapshotsAsync(sandboxId, static () => Task.FromResult(0));

  private async Task<T> BoundedWaitAsync<T>(string sandboxId, Func<Task, Task<T>> wait)
  {
    using var timerCts = new CancellationTokenSource();
    var timeoutTask = Task.Delay(snapshotWaitMs, timerCts.Token);
    try
    {
      return await wait(timeoutTask);
    }
    finally
    {
      timerCts.Cancel();
    }
  }

  public async Task<T> AfterSnapshotsAsync<T>(string sandboxId, Func<Task<T>> call)
  {
    Task<T>? immediate = null;
    lock (gate)
    {
      if (!inFlight.ContainsKey(sandboxId))
        immediate = call();
    }
    if (immediate is not null)
      return await immediate;

    Task<T>? resultTask = null;
    await BoundedWaitAsync(sandboxId, async timeoutTask =>
    {
      while (true)
      {
        Task? pending;
        lock (gate)
        {
          if (!inFlight.TryGetValue(sandboxId, out pending))
          {
            resultTask = call();
            _ = resultTask.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
            return 0;
          }
        }
        var completed = await Task.WhenAny(pending, timeoutTask);
        if (completed == timeoutTask)
          throw new TimeoutException($"Timed out waiting for snapshot of sandbox {sandboxId}");
      }
    });
    return await resultTask!;
  }

  public async Task<(T Value, IReadOnlySet<string> SnapshotIds)> ObserveSnapshotListingAsync<T>(Func<Task<T>> read)
  {
    HashSet<string> ids;
    lock (gate)
    {
      ids = [.. inFlight.Keys];
      listingSnapshots.Add(ids);
    }
    try
    {
      var value = await read();
      lock (gate) return (value, new HashSet<string>(ids, StringComparer.Ordinal));
    }
    finally
    {
      lock (gate) listingSnapshots.Remove(ids);
    }
  }

  public Task<T> WithSnapshotGateAsync<T>(string sandboxId, Func<Task<T>> take)
  {
    return AfterSnapshotsAsync(sandboxId, () =>
    {
      var work = Task.Run(take);
      var settled = work.ContinueWith(static _ => { }, TaskScheduler.Default);
      lock (gate)
      {
        inFlight[sandboxId] = settled;
        foreach (var set in listingSnapshots) set.Add(sandboxId);
      }
      _ = settled.ContinueWith(_ =>
      {
        lock (gate)
        {
          if (inFlight.TryGetValue(sandboxId, out var current) && ReferenceEquals(current, settled))
            inFlight.Remove(sandboxId);
        }
      }, TaskScheduler.Default);

      return BoundedWaitAsync(sandboxId, async timeoutTask =>
      {
        var completed = await Task.WhenAny(work, timeoutTask);
        if (completed == timeoutTask)
          throw new TimeoutException($"Timed out waiting for snapshot of sandbox {sandboxId}");
        return await work;
      });
    });
  }
}

public sealed class E2bHttpSandboxClient : IE2bSandboxClient
{
  private readonly HttpClient http;
  private readonly string apiKey;
  private readonly string baseUrl;
  private readonly string sandboxDomain;
  private readonly string? guestBaseUrl;

  public bool SupportsReadHandle => true;

  public E2bHttpSandboxClient(
    HttpClient http,
    string apiKey,
    string? baseUrl = null,
    string? sandboxDomain = null,
    string? guestBaseUrl = null)
  {
    this.http = http;
    this.apiKey = apiKey;
    this.sandboxDomain = sandboxDomain ?? "e2b.app";
    this.baseUrl = (baseUrl ?? $"https://api.{this.sandboxDomain}").TrimEnd('/');
    this.guestBaseUrl = guestBaseUrl?.TrimEnd('/');
  }

  private async Task<(int Status, string Body)> SendControlAsync(
    HttpMethod method,
    string path,
    JsonNode? body = null,
    CancellationToken cancel = default)
  {
    using var req = new HttpRequestMessage(method, $"{baseUrl}{path}");
    req.Headers.TryAddWithoutValidation("X-API-Key", apiKey);
    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    if (body is not null)
    {
      req.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body.ToJsonString(CodeSandboxSupport.CompactJson)));
      req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
    }
    using var res = await http.SendAsync(req, cancel);
    var text = await res.Content.ReadAsStringAsync(cancel);
    return ((int)res.StatusCode, text);
  }

  private static E2bSandboxInfo ParseInfo(JsonObject obj, string fallbackId)
  {
    var mounts = new List<E2bVolumeMount>();
    if (obj["volumeMounts"] is JsonArray mArr)
    {
      foreach (var m in mArr)
      {
        if (m is not JsonObject mo) continue;
        var name = CodeSandboxSupport.ReadJsonString(mo["name"]);
        var path = CodeSandboxSupport.ReadJsonString(mo["path"]);
        if (!string.IsNullOrEmpty(name) && !string.IsNullOrEmpty(path))
          mounts.Add(new E2bVolumeMount(name, path));
      }
    }
    E2bSandboxLifecycle? lifecycle = null;
    if (obj["lifecycle"] is JsonObject lc)
      lifecycle = new E2bSandboxLifecycle(CodeSandboxSupport.ReadJsonBool(lc["autoResume"]));
    else if (obj["autoResume"] is JsonObject ar)
      lifecycle = new E2bSandboxLifecycle(CodeSandboxSupport.ReadJsonBool(ar["enabled"]));

    return new E2bSandboxInfo(
      SandboxId: CodeSandboxSupport.ReadJsonString(obj["sandboxID"]) ?? CodeSandboxSupport.ReadJsonString(obj["sandboxId"]) ?? fallbackId,
      Lifecycle: lifecycle,
      TemplateId: CodeSandboxSupport.ReadJsonString(obj["templateID"]) ?? CodeSandboxSupport.ReadJsonString(obj["templateId"]),
      State: CodeSandboxSupport.ReadJsonString(obj["state"]),
      Metadata: CodeSandboxSupport.ReadStringMap(obj["metadata"]),
      StartedAt: CodeSandboxSupport.ReadJsonString(obj["startedAt"]),
      EndAt: CodeSandboxSupport.ReadJsonString(obj["endAt"]),
      VolumeMounts: mounts.Count > 0 ? mounts : null);
  }

  public async Task<IE2bSandboxHandle> CreateAsync(E2bCreateSandboxRequest request, CancellationToken cancel = default)
  {
    var payload = new JsonObject
    {
      ["templateID"] = request.TemplateId,
      ["timeout"] = Math.Max(1, (int)Math.Ceiling(request.TimeoutMs / 1000.0)),
      ["autoPause"] = request.OnTimeout == "pause",
      ["autoPauseMemory"] = request.KeepMemory,
      ["autoResume"] = new JsonObject { ["enabled"] = request.AutoResume },
      ["envVars"] = ToJsonObject(request.Envs),
      ["metadata"] = ToJsonObject(request.Metadata)
    };
    if (request.VolumeMounts is { Count: > 0 })
    {
      var arr = new JsonArray();
      foreach (var (mountPath, volumeName) in request.VolumeMounts)
        arr.Add(new JsonObject { ["path"] = mountPath, ["name"] = volumeName });
      payload["volumeMounts"] = arr;
    }

    var (status, body) = await SendControlAsync(HttpMethod.Post, "/sandboxes", payload, cancel);
    if (status == 404) throw new E2bSandboxNotFoundException($"E2B template not found: {body}");
    if (status >= 400) throw new InvalidOperationException($"E2B POST /sandboxes failed ({status}): {body}");
    var obj = JsonNode.Parse(body)?.AsObject() ?? throw new InvalidOperationException("Invalid E2B create response");
    var id = CodeSandboxSupport.ReadJsonString(obj["sandboxID"]) ?? CodeSandboxSupport.ReadJsonString(obj["sandboxId"]) ?? "";
    var domain = CodeSandboxSupport.ReadJsonString(obj["domain"]) ?? sandboxDomain;
    var token = CodeSandboxSupport.ReadJsonString(obj["envdAccessToken"]) ?? "";
    var version = CodeSandboxSupport.ReadJsonString(obj["envdVersion"]) ?? "";
    return new E2bHttpSandboxHandle(this, id, domain, token, version);
  }

  public async Task<IE2bSandboxHandle> ConnectAsync(string sandboxId, int? timeoutMs = null, CancellationToken cancel = default)
  {
    var payload = timeoutMs.HasValue
      ? new JsonObject { ["timeout"] = Math.Max(1, (int)Math.Ceiling(timeoutMs.Value / 1000.0)) }
      : new JsonObject();
    var (status, body) = await SendControlAsync(HttpMethod.Post, $"/v2/sandboxes/{Uri.EscapeDataString(sandboxId)}/connect", payload, cancel);
    if (status == 404) throw new E2bSandboxNotFoundException($"Sandbox {sandboxId} not found");
    if (status >= 400) throw new InvalidOperationException($"E2B connect failed ({status}): {body}");
    var obj = JsonNode.Parse(body)?.AsObject() ?? new JsonObject();
    var id = CodeSandboxSupport.ReadJsonString(obj["sandboxID"]) ?? CodeSandboxSupport.ReadJsonString(obj["sandboxId"]) ?? sandboxId;
    var domain = CodeSandboxSupport.ReadJsonString(obj["domain"]) ?? sandboxDomain;
    var token = CodeSandboxSupport.ReadJsonString(obj["envdAccessToken"]) ?? "";
    var version = CodeSandboxSupport.ReadJsonString(obj["envdVersion"]) ?? "";
    return new E2bHttpSandboxHandle(this, id, domain, token, version);
  }

  public E2bPassiveReadHandle ReadHandle(string serialized)
  {
    var obj = JsonNode.Parse(serialized)?.AsObject() ?? throw new InvalidOperationException("Invalid E2B read descriptor");
    var id = CodeSandboxSupport.ReadJsonString(obj["sandboxId"]) ?? "";
    var domain = CodeSandboxSupport.ReadJsonString(obj["sandboxDomain"]) ?? sandboxDomain;
    var token = CodeSandboxSupport.ReadJsonString(obj["envdAccessToken"]) ?? "";
    var version = CodeSandboxSupport.ReadJsonString(obj["envdVersion"]) ?? "";
    var handle = new E2bHttpSandboxHandle(this, id, domain, token, version);
    return new E2bPassiveReadHandle(id, (path, ct) => handle.ReadFileBytesAsync(path, 10_000, ct));
  }

  public async Task<IReadOnlyList<E2bSandboxListItem>> ListAsync(CancellationToken cancel = default)
  {
    var (status, body) = await SendControlAsync(HttpMethod.Get, "/v2/sandboxes", null, cancel);
    if (status >= 400) throw new InvalidOperationException($"E2B list sandboxes failed ({status}): {body}");
    var node = JsonNode.Parse(body);
    var arr = node as JsonArray ?? (node as JsonObject)?["sandboxes"] as JsonArray
      ?? throw new InvalidOperationException($"e2b: Sandbox.list() returned a shape this adapter cannot read ({body[..Math.Min(200, body.Length)]}) — refusing to answer an empty listing, since every consumer of it reads emptiness as absence");
    var items = new List<E2bSandboxListItem>();
    foreach (var el in arr)
    {
      if (el is not JsonObject obj) continue;
      var id = CodeSandboxSupport.ReadJsonString(obj["sandboxID"]) ?? CodeSandboxSupport.ReadJsonString(obj["sandboxId"]);
      if (string.IsNullOrEmpty(id)) continue;
      var mounts = new List<E2bVolumeMount>();
      if (obj["volumeMounts"] is JsonArray mArr)
      {
        foreach (var m in mArr)
        {
          if (m is not JsonObject mo) continue;
          var mn = CodeSandboxSupport.ReadJsonString(mo["name"]);
          var mp = CodeSandboxSupport.ReadJsonString(mo["path"]);
          if (!string.IsNullOrEmpty(mn) && !string.IsNullOrEmpty(mp)) mounts.Add(new E2bVolumeMount(mn, mp));
        }
      }
      items.Add(new E2bSandboxListItem(
        SandboxId: id,
        State: CodeSandboxSupport.ReadJsonString(obj["state"]),
        Name: CodeSandboxSupport.ReadJsonString(obj["alias"]) ?? CodeSandboxSupport.ReadJsonString(obj["name"]),
        VolumeMounts: mounts.Count > 0 ? mounts : null));
    }
    return items;
  }

  public async Task<bool> KillAsync(string sandboxId, CancellationToken cancel = default)
  {
    var (status, body) = await SendControlAsync(HttpMethod.Delete, $"/sandboxes/{Uri.EscapeDataString(sandboxId)}", null, cancel);
    if (status == 404) return false;
    if (status >= 400) throw new InvalidOperationException($"E2B kill failed ({status}): {body}");
    return true;
  }

  public async Task<E2bSandboxInfo> GetInfoAsync(string sandboxId, CancellationToken cancel = default)
  {
    var (status, body) = await SendControlAsync(HttpMethod.Get, $"/sandboxes/{Uri.EscapeDataString(sandboxId)}", null, cancel);
    if (status == 404) throw new E2bSandboxNotFoundException($"Sandbox {sandboxId} not found");
    if (status >= 400) throw new InvalidOperationException($"E2B getInfo failed ({status}): {body}");
    var obj = JsonNode.Parse(body)?.AsObject() ?? throw new InvalidOperationException("Invalid E2B getInfo response");
    return ParseInfo(obj, sandboxId);
  }

  public async Task<E2bVolume> CreateVolumeAsync(string name, CancellationToken cancel = default)
  {
    var (status, body) = await SendControlAsync(HttpMethod.Post, "/volumes", new JsonObject { ["name"] = name }, cancel);
    if (status >= 400) throw new InvalidOperationException($"E2B createVolume failed ({status}): {body}");
    var obj = JsonNode.Parse(body)?.AsObject() ?? throw new InvalidOperationException("Invalid E2B createVolume response");
    return new E2bVolume(
      CodeSandboxSupport.ReadJsonString(obj["name"]) ?? name,
      CodeSandboxSupport.ReadJsonString(obj["volumeID"]) ?? CodeSandboxSupport.ReadJsonString(obj["volumeId"]) ?? "");
  }

  public async Task<IReadOnlyList<E2bVolume>> ListVolumesAsync(CancellationToken cancel = default)
  {
    var (status, body) = await SendControlAsync(HttpMethod.Get, "/volumes", null, cancel);
    if (status >= 400) throw new InvalidOperationException($"E2B listVolumes failed ({status}): {body}");
    var arr = JsonNode.Parse(body) as JsonArray ?? [];
    var volumes = new List<E2bVolume>();
    foreach (var el in arr)
    {
      if (el is not JsonObject obj) continue;
      var name = CodeSandboxSupport.ReadJsonString(obj["name"]);
      var id = CodeSandboxSupport.ReadJsonString(obj["volumeID"]) ?? CodeSandboxSupport.ReadJsonString(obj["volumeId"]);
      if (!string.IsNullOrEmpty(name) && !string.IsNullOrEmpty(id)) volumes.Add(new E2bVolume(name, id));
    }
    return volumes;
  }

  public async Task<bool> DestroyVolumeAsync(string volumeId, CancellationToken cancel = default)
  {
    var (status, body) = await SendControlAsync(HttpMethod.Delete, $"/volumes/{Uri.EscapeDataString(volumeId)}", null, cancel);
    if (status == 404) return false;
    if (status >= 400) throw new InvalidOperationException($"E2B destroyVolume failed ({status}): {body}");
    return true;
  }

  public async Task<E2bSnapshot> CreateSnapshotAsync(string sandboxId, string name, CancellationToken cancel = default)
  {
    var (status, body) = await SendControlAsync(
      HttpMethod.Post,
      $"/sandboxes/{Uri.EscapeDataString(sandboxId)}/snapshots",
      new JsonObject { ["name"] = name },
      cancel);
    if (status >= 400) throw new InvalidOperationException($"E2B createSnapshot failed ({status}): {body}");
    var obj = JsonNode.Parse(body)?.AsObject() ?? throw new InvalidOperationException("Invalid E2B createSnapshot response");
    var snapId = CodeSandboxSupport.ReadJsonString(obj["snapshotID"]) ?? CodeSandboxSupport.ReadJsonString(obj["snapshotId"]) ?? name;
    var names = new List<string>();
    if (obj["names"] is JsonArray nArr)
    {
      foreach (var n in nArr)
        if (CodeSandboxSupport.ReadJsonString(n) is { } s) names.Add(s);
    }
    return new E2bSnapshot(snapId, names.Count > 0 ? names : null);
  }

  public async Task<IReadOnlyList<E2bSnapshot>> ListSnapshotsAsync(string? name = null, int? limit = null, CancellationToken cancel = default)
  {
    var qp = new List<string>();
    if (!string.IsNullOrEmpty(name)) qp.Add($"name={Uri.EscapeDataString(name)}");
    if (limit.HasValue) qp.Add($"limit={limit.Value}");
    var path = qp.Count > 0 ? $"/snapshots?{string.Join("&", qp)}" : "/snapshots";
    var (status, body) = await SendControlAsync(HttpMethod.Get, path, null, cancel);
    if (status >= 400) throw new InvalidOperationException($"E2B listSnapshots failed ({status}): {body}");
    var arr = JsonNode.Parse(body) as JsonArray ?? [];
    var snaps = new List<E2bSnapshot>();
    foreach (var el in arr)
    {
      if (el is not JsonObject obj) continue;
      var snapId = CodeSandboxSupport.ReadJsonString(obj["snapshotID"]) ?? CodeSandboxSupport.ReadJsonString(obj["snapshotId"]);
      if (string.IsNullOrEmpty(snapId)) continue;
      var names = new List<string>();
      if (obj["names"] is JsonArray nArr)
      {
        foreach (var n in nArr)
          if (CodeSandboxSupport.ReadJsonString(n) is { } s) names.Add(s);
      }
      snaps.Add(new E2bSnapshot(snapId, names.Count > 0 ? names : null));
    }
    return snaps;
  }

  public async Task<bool> DeleteSnapshotAsync(string snapshotId, CancellationToken cancel = default)
  {
    var (status, body) = await SendControlAsync(HttpMethod.Delete, $"/snapshots/{Uri.EscapeDataString(snapshotId)}", null, cancel);
    if (status == 404) return false;
    if (status >= 400) throw new InvalidOperationException($"E2B deleteSnapshot failed ({status}): {body}");
    return true;
  }

  private static JsonObject ToJsonObject(IReadOnlyDictionary<string, string> map)
  {
    var obj = new JsonObject();
    foreach (var (k, v) in map) obj[k] = v;
    return obj;
  }

  private sealed class E2bHttpSandboxHandle(
    E2bHttpSandboxClient owner,
    string sandboxId,
    string domain,
    string envdAccessToken,
    string envdVersion) : IE2bSandboxHandle
  {
    public string SandboxId => sandboxId;
    public bool SupportsPause => true;
    public bool SupportsDownloadUrl => true;
    public bool SupportsUpdateNetwork => true;

    public string ReadDescriptor() =>
      new JsonObject
      {
        ["sandboxId"] = sandboxId,
        ["sandboxDomain"] = domain,
        ["envdAccessToken"] = envdAccessToken,
        ["envdVersion"] = envdVersion
      }.ToJsonString(CodeSandboxSupport.CompactJson);

    private string GuestEndpoint => owner.guestBaseUrl ?? $"https://49983-{sandboxId}.{domain}";

    private HttpRequestMessage CreateGuestRequest(HttpMethod method, string path)
    {
      var req = new HttpRequestMessage(method, $"{GuestEndpoint}{path}");
      if (!string.IsNullOrEmpty(envdAccessToken))
        req.Headers.TryAddWithoutValidation("X-Access-Token", envdAccessToken);
      req.Headers.TryAddWithoutValidation("E2b-Sandbox-Id", sandboxId);
      req.Headers.TryAddWithoutValidation("E2b-Sandbox-Port", "49983");
      return req;
    }

    public string GetHost(int port) => $"{port}-{sandboxId}.{domain}";

    public async Task<IE2bCommandHandle> RunCommandBackgroundAsync(string cmd, E2bCommandRunOptions opts, CancellationToken cancel = default)
    {
      var result = await RunCommandAsync(cmd, opts, cancel);
      opts.OnStdout?.Invoke(result.Stdout);
      opts.OnStderr?.Invoke(result.Stderr);
      return new CompletedE2bCommandHandle(result);
    }

    public async Task<SandboxExecResult> RunCommandAsync(string cmd, E2bCommandRunOptions? opts = null, CancellationToken cancel = default)
    {
      using var req = CreateGuestRequest(HttpMethod.Post, "/process.Process/Start");
      req.Headers.TryAddWithoutValidation("Connect-Protocol-Version", "1");
      var payload = new JsonObject
      {
        ["process"] = new JsonObject
        {
          ["cmd"] = "/bin/bash",
          ["args"] = new JsonArray { "-l", "-c", cmd },
          ["cwd"] = opts?.Cwd ?? "/workspace",
          ["envs"] = opts?.Envs is not null ? ToJsonObject(opts.Envs) : new JsonObject()
        }
      };
      req.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(payload.ToJsonString(CodeSandboxSupport.CompactJson)));
      req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
      using var res = await owner.http.SendAsync(req, cancel);
      var text = await res.Content.ReadAsStringAsync(cancel);
      if ((int)res.StatusCode >= 400)
        throw new InvalidOperationException($"E2B exec failed ({(int)res.StatusCode}): {text}");
      var obj = JsonNode.Parse(text)?.AsObject() ?? new JsonObject();
      var execResult = new SandboxExecResult(
        CodeSandboxSupport.ReadJsonString(obj["stdout"]) ?? "",
        CodeSandboxSupport.ReadJsonString(obj["stderr"]) ?? "",
        CodeSandboxSupport.ReadJsonInt32(obj["exitCode"]) ?? 0);
      if (execResult.ExitCode != 0) throw new E2bCommandExitException(execResult);
      return execResult;
    }

    public async Task<string> ReadFileAsync(string path, CancellationToken cancel = default) =>
      Encoding.UTF8.GetString(await ReadFileBytesAsync(path, null, cancel));

    public async Task<byte[]> ReadFileBytesAsync(string path, int? requestTimeoutMs = null, CancellationToken cancel = default)
    {
      using var cts = requestTimeoutMs.HasValue
        ? CancellationTokenSource.CreateLinkedTokenSource(cancel)
        : null;
      if (cts is not null) cts.CancelAfter(requestTimeoutMs!.Value);
      var ct = cts?.Token ?? cancel;
      using var req = CreateGuestRequest(HttpMethod.Get, $"/files?path={Uri.EscapeDataString(path)}");
      using var res = await owner.http.SendAsync(req, ct);
      if ((int)res.StatusCode == 404) throw new E2bFileNotFoundException($"File not found: {path}");
      if ((int)res.StatusCode >= 400)
        throw new IOException($"E2B readFile failed ({(int)res.StatusCode}): {await res.Content.ReadAsStringAsync(ct)}");
      return await res.Content.ReadAsByteArrayAsync(ct);
    }

    public Task WriteFileAsync(string path, string content, CancellationToken cancel = default) =>
      WriteFileBytesAsync(path, Encoding.UTF8.GetBytes(content), cancel);

    public async Task WriteFileBytesAsync(string path, byte[] data, CancellationToken cancel = default)
    {
      using var req = CreateGuestRequest(HttpMethod.Post, $"/files?path={Uri.EscapeDataString(path)}");
      using var form = new MultipartFormDataContent();
      var fileContent = new ByteArrayContent(data);
      form.Add(fileContent, "file", Path.GetFileName(path));
      req.Content = form;
      using var res = await owner.http.SendAsync(req, cancel);
      if ((int)res.StatusCode >= 400)
        throw new IOException($"E2B writeFile failed ({(int)res.StatusCode}): {await res.Content.ReadAsStringAsync(cancel)}");
    }

    public async Task RemoveFileAsync(string path, CancellationToken cancel = default)
    {
      using var req = CreateGuestRequest(HttpMethod.Post, "/filesystem.Filesystem/Remove");
      req.Headers.TryAddWithoutValidation("Connect-Protocol-Version", "1");
      req.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(new JsonObject { ["path"] = path }.ToJsonString(CodeSandboxSupport.CompactJson)));
      req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
      using var res = await owner.http.SendAsync(req, cancel);
      if ((int)res.StatusCode == 404) throw new E2bFileNotFoundException($"File not found: {path}");
      if ((int)res.StatusCode >= 400)
        throw new IOException($"E2B removeFile failed ({(int)res.StatusCode}): {await res.Content.ReadAsStringAsync(cancel)}");
    }

    public Task<string> GetDownloadUrlAsync(string path, int useSignatureExpirationSeconds, CancellationToken cancel = default)
    {
      cancel.ThrowIfCancellationRequested();
      var exp = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + useSignatureExpirationSeconds;
      var sig = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
        Encoding.UTF8.GetBytes($"{path}:{exp}:{envdAccessToken}"))).ToLowerInvariant();
      return Task.FromResult(
        $"https://49983-{sandboxId}.{domain}/files?path={Uri.EscapeDataString(path)}&signature={sig}&signature_expiration={exp}");
    }

    public async Task SetTimeoutAsync(int ms, CancellationToken cancel = default)
    {
      var (status, body) = await owner.SendControlAsync(
        HttpMethod.Post,
        $"/sandboxes/{Uri.EscapeDataString(sandboxId)}/timeout",
        new JsonObject { ["timeout"] = Math.Max(1, (int)Math.Ceiling(ms / 1000.0)) },
        cancel);
      if (status >= 400) throw new InvalidOperationException($"E2B setTimeout failed ({status}): {body}");
    }

    public async Task KillAsync(CancellationToken cancel = default)
    {
      await owner.KillAsync(sandboxId, cancel);
    }

    public async Task<bool> PauseAsync(CancellationToken cancel = default)
    {
      var (status, body) = await owner.SendControlAsync(
        HttpMethod.Post,
        $"/sandboxes/{Uri.EscapeDataString(sandboxId)}/pause",
        new JsonObject { ["memory"] = true },
        cancel);
      if (status == 409) return false;
      if (status >= 400) throw new InvalidOperationException($"E2B pause failed ({status}): {body}");
      return true;
    }

    public async Task<bool> IsRunningAsync(CancellationToken cancel = default)
    {
      try
      {
        var info = await owner.GetInfoAsync(sandboxId, cancel);
        return info.State == "running";
      }
      catch (E2bSandboxNotFoundException)
      {
        return false;
      }
    }

    public async Task UpdateNetworkAsync(E2bNetworkUpdateOptions opts, CancellationToken cancel = default)
    {
      var payload = new JsonObject();
      if (opts.AllowOut is not null)
      {
        var arr = new JsonArray();
        foreach (var a in opts.AllowOut) arr.Add(a);
        payload["allowOut"] = arr;
      }
      if (opts.DenyOut is not null)
      {
        var arr = new JsonArray();
        foreach (var d in opts.DenyOut) arr.Add(d);
        payload["denyOut"] = arr;
      }
      var (status, body) = await owner.SendControlAsync(
        HttpMethod.Post,
        $"/sandboxes/{Uri.EscapeDataString(sandboxId)}/network",
        payload,
        cancel);
      if (status >= 400) throw new InvalidOperationException($"E2B updateNetwork failed ({status}): {body}");
    }
  }

  private sealed class CompletedE2bCommandHandle(SandboxExecResult result) : IE2bCommandHandle
  {
    public int Pid => 1;
    public string? Stdout => result.Stdout;
    public string? Stderr => result.Stderr;
    public int? ExitCode => result.ExitCode;
    public Task<SandboxExecResult> WaitAsync(CancellationToken cancel = default) => Task.FromResult(result);
    public Task SendStdinAsync(string data, CancellationToken cancel = default) => Task.CompletedTask;
    public Task<bool> KillAsync(CancellationToken cancel = default) => Task.FromResult(false);
  }
}

public sealed record E2bEgressProbeCodes(string Allowed, string DeniedHost, string DeniedIp);

public sealed class E2bCodeSandboxProvider :
  ICodeSandboxProvider,
  IVolumeSandboxProvider,
  ITemplateSandboxProvider,
  IDescribableSandboxProvider,
  IEgressVerifiableSandboxProvider,
  IPassiveReadSandboxProvider,
  IAgentSandboxProvider
{
  public const int DefaultPreviewPort = 5173;
  public const int DefaultTimeoutMs = 60 * 60 * 1000;
  public const int DefaultSpawnTimeoutMs = 60 * 60 * 1000;
  public const int DefaultPtyTimeoutMs = 60 * 60 * 1000;
  public const int ExitCodeUnknown = 137;
  public const int ImportPieceBytes = 8 * 1024 * 1024;
  public const int ExportReadTimeoutMs = 300_000;
  public const string AllTraffic = "0.0.0.0/0";
  private const string EgressProbeAllow = "registry.npmjs.org";
  private const string EgressProbeDeny = "example.com";
  private const int ListConnectConcurrency = 16;

  public static readonly IReadOnlyList<string> NonPublicIpv4Cidrs =
  [
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/4",
    "240.0.0.0/4"
  ];

  private static readonly Regex HttpStatusCodePattern = new(@"^[1-5]\d\d$", RegexOptions.CultureInvariant);
  private static readonly Regex ZeroCodePattern = new(@"^0+$", RegexOptions.CultureInvariant);

  private readonly string apiKey;
  private readonly string templateId;
  private readonly int defaultPreviewPort;
  private readonly int defaultTimeoutMs;
  private readonly string[] defaultAllowOut;
  private readonly IE2bReadHandleStore? readHandleStore;
  private readonly string? baseUrl;
  private readonly string? sandboxDomain;
  private readonly string? guestBaseUrl;
  private readonly int settleProbeMs;
  private readonly int exitReportGraceMs;
  private readonly HttpClient? httpClient;
  private readonly IE2bSandboxClient? clientOverride;
  private readonly ConcurrentDictionary<string, IE2bSandboxHandle> readHandles = new(StringComparer.Ordinal);
  private readonly E2bSnapshotGate snapshotGate;
  private readonly TimeProvider clock;
  private IE2bSandboxClient? lazyHttpClient;

  public string Name => "e2b";
  public ProductionHostingCapabilities HostingCapabilities { get; } = new(LongLived: false, Routable: false);

  public E2bCodeSandboxProvider(
    E2bCodeSandboxConfig? config = null,
    IE2bSandboxClient? clientOverride = null,
    HttpClient? httpClient = null,
    IConfiguration? configuration = null,
    Func<string, string?>? env = null,
    E2bSnapshotGate? snapshotGate = null,
    TimeProvider? clock = null)
  {
    var cfg = config ?? new E2bCodeSandboxConfig();
    var envLookup = CodeSandboxSupport.EnvLookup(configuration, env);
    apiKey = cfg.ApiKey ?? envLookup("E2B_API_KEY") ?? "";
    templateId = cfg.TemplateId ?? envLookup("E2B_TEMPLATE_ID") ?? "base";
    defaultPreviewPort = cfg.DefaultPreviewPort ?? DefaultPreviewPort;
    defaultTimeoutMs = cfg.DefaultTimeoutMs ?? DefaultTimeoutMs;
    defaultAllowOut = cfg.DefaultAllowOut is not null ? [.. cfg.DefaultAllowOut] : [];
    readHandleStore = cfg.ReadHandleStore;
    baseUrl = cfg.BaseUrl;
    sandboxDomain = cfg.SandboxDomain;
    guestBaseUrl = cfg.GuestBaseUrl;
    settleProbeMs = cfg.SettleProbeMs ?? 1_500;
    exitReportGraceMs = cfg.ExitReportGraceMs ?? 2_000;
    this.httpClient = httpClient;
    this.clientOverride = clientOverride;
    this.snapshotGate = snapshotGate ?? new E2bSnapshotGate(cfg.SnapshotWaitMs ?? 60_000);
    this.clock = clock ?? TimeProvider.System;
  }

  public static string BareSnapshotName(E2bSnapshot snapshot)
  {
    var full = snapshot.Names is { Count: > 0 } ? snapshot.Names[0] : snapshot.SnapshotId;
    var colonIdx = full.LastIndexOf(':');
    var withoutTag = colonIdx >= 0 ? full[..colonIdx] : full;
    var slashIdx = withoutTag.LastIndexOf('/');
    return slashIdx >= 0 ? withoutTag[(slashIdx + 1)..] : withoutTag;
  }

  public static EgressVerdict ClassifyEgressProbe(E2bEgressProbeCodes codes)
  {
    static bool Answered(string c) => HttpStatusCodePattern.IsMatch(c);
    static bool Blocked(string c) => c.Length == 0 || ZeroCodePattern.IsMatch(c);

    if (Answered(codes.DeniedHost) || Answered(codes.DeniedIp))
    {
      return new EgressVerdict(
        State: "open",
        Detail: $"Non-allow-listed egress was reachable (host={codes.DeniedHost}, rawIP={codes.DeniedIp}, allowed={codes.Allowed}).",
        Remediation: "Ensure updateNetwork applies allowOut + denyOut:[0.0.0.0/0]; check the E2B account supports network policy.");
    }
    if (!Answered(codes.Allowed))
    {
      return new EgressVerdict(
        State: "inconclusive",
        Detail: $"probe sandbox had no network (allowed={codes.Allowed}; host={codes.DeniedHost}, rawIP={codes.DeniedIp}).",
        Remediation: "The allow-listed control host did not answer, so the probe observed nothing. Check the sandbox template / E2B networking.");
    }
    if (Blocked(codes.DeniedHost) && Blocked(codes.DeniedIp))
    {
      return new EgressVerdict(
        State: "filtered",
        Detail: $"deny-by-default verified: {EgressProbeAllow}={codes.Allowed} reachable; {EgressProbeDeny}={codes.DeniedHost} and raw IP={codes.DeniedIp} blocked.");
    }
    return new EgressVerdict(
      State: "inconclusive",
      Detail: $"Egress probe output was unreadable (host={codes.DeniedHost}, rawIP={codes.DeniedIp}, allowed={codes.Allowed}).");
  }

  private IE2bSandboxClient RequireClient()
  {
    if (clientOverride is not null) return clientOverride;
    if (string.IsNullOrEmpty(apiKey))
      throw new InvalidOperationException("E2B provider requires an API key (config.apiKey or E2B_API_KEY)");
    return lazyHttpClient ??= new E2bHttpSandboxClient(
      httpClient ?? new HttpClient(),
      apiKey,
      baseUrl,
      sandboxDomain,
      guestBaseUrl);
  }

  private static bool IsSandboxNotFound(IE2bSandboxClient client, Exception ex) =>
    client.IsNotFound(ex) || ex is E2bSandboxNotFoundException;

  private static string ToCoreStatus(string? state) =>
    state == "paused" ? "sleeping" : "running";

  private static string? ToIso(string? value)
  {
    if (string.IsNullOrEmpty(value)) return null;
    if (!DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dt))
      return null;
    return dt.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
  }

  private async Task RememberReadHandleAsync(IE2bSandboxHandle sbx, CancellationToken cancel)
  {
    readHandles[sbx.SandboxId] = sbx;
    if (readHandleStore is not null && sbx.ReadDescriptor() is { Length: > 0 } descriptor)
    {
      try { await readHandleStore.SetAsync(sbx.SandboxId, descriptor, cancel); }
      catch { /* live handle remains usable */ }
    }
  }

  public Task<ICodeSandbox> CreateAsync(SandboxConfig config, CancellationToken cancel = default) =>
    CreateSandboxAsync(config, "pause", cancel);

  private async Task<ICodeSandbox> CreateSandboxAsync(SandboxConfig config, string onTimeout, CancellationToken cancel)
  {
    var client = RequireClient();
    var tplId = config.TemplateId ?? templateId;
    if (!string.IsNullOrEmpty(config.VolumeName) && string.IsNullOrEmpty(config.VolumeMountPath))
    {
      throw new InvalidOperationException(
        $"E2B requires a volumeMountPath alongside volumeName (\"{config.VolumeName}\"): a volume mounted at the workspace root would shadow the template's node_modules");
    }

    var metadata = new Dictionary<string, string>(StringComparer.Ordinal) { ["projectId"] = config.ProjectId };
    if (config.Labels is not null)
    {
      foreach (var (k, v) in config.Labels) metadata[k] = v;
    }
    var mounts = !string.IsNullOrEmpty(config.VolumeName)
      ? new Dictionary<string, string>(StringComparer.Ordinal) { [config.VolumeMountPath!] = config.VolumeName }
      : null;

    var sbx = await client.CreateAsync(new E2bCreateSandboxRequest(
      TemplateId: tplId,
      TimeoutMs: defaultTimeoutMs,
      Envs: config.Env ?? new Dictionary<string, string>(StringComparer.Ordinal),
      Metadata: metadata,
      OnTimeout: onTimeout,
      KeepMemory: onTimeout != "kill",
      AutoResume: false,
      VolumeMounts: mounts), cancel);
    await RememberReadHandleAsync(sbx, cancel);

    var handle = new E2bCodeSandbox(this, sbx, client, defaultPreviewPort, defaultTimeoutMs);
    if (defaultAllowOut.Length > 0)
    {
      try
      {
        await handle.ApplyNetworkAsync(defaultAllowOut, false, cancel);
      }
      catch (Exception ex)
      {
        try
        {
          await DestroyAsync(sbx.SandboxId, CancellationToken.None);
        }
        catch (Exception destroyEx)
        {
          throw new InvalidOperationException(
            $"E2B sandbox {sbx.SandboxId} was created but its egress policy failed to apply, and destroying it failed too — it is orphaned: {destroyEx.Message}",
            ex);
        }
        throw;
      }
    }
    return handle;
  }

  public Task<ICodeSandbox?> GetAsync(string id, CancellationToken cancel = default) =>
    ConnectHandleAsync(id, resetDeadline: true, cancel);

  private async Task<ICodeSandbox?> ConnectHandleAsync(string id, bool resetDeadline, CancellationToken cancel)
  {
    var client = RequireClient();
    try
    {
      var sbx = await snapshotGate.AfterSnapshotsAsync(id, () =>
        client.ConnectAsync(id, resetDeadline ? defaultTimeoutMs : null, cancel));
      await RememberReadHandleAsync(sbx, cancel);
      return new E2bCodeSandbox(this, sbx, client, defaultPreviewPort, defaultTimeoutMs);
    }
    catch (Exception ex) when (IsSandboxNotFound(client, ex))
    {
      return null;
    }
  }

  public async Task<IPassiveSandboxReader?> ReadOnlyAsync(string id, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsGetInfo) return null;

    async Task<bool> ReadableAsync(CancellationToken ct)
    {
      var info = await snapshotGate.AfterSnapshotsAsync(id, () => client.GetInfoAsync(id, ct));
      return info.State == "running" && info.Lifecycle?.AutoResume == false;
    }

    if (!await ReadableAsync(cancel)) return null;

    Func<string, CancellationToken, Task<byte[]>>? readBytes = null;
    if (readHandles.TryGetValue(id, out var handle))
    {
      readBytes = (path, ct) => handle.ReadFileBytesAsync(path, 10_000, ct);
    }
    else if (readHandleStore is not null && client.SupportsReadHandle)
    {
      var serialized = await readHandleStore.GetAsync(id, cancel);
      if (!string.IsNullOrEmpty(serialized))
      {
        var restored = client.ReadHandle(serialized);
        if (restored.SandboxId != id)
          throw new InvalidOperationException("Passive sandbox handle identity mismatch");
        readBytes = restored.ReadFileAsync;
      }
    }
    if (readBytes is null) return null;

    return new PassiveSandboxReader(
      readFileBytesAsync: async (path, ct) =>
      {
        if (!await ReadableAsync(ct))
          throw new InvalidOperationException("Passive sandbox files unavailable");
        try
        {
          return await snapshotGate.AfterSnapshotsAsync(id, () => readBytes(path, ct));
        }
        catch (Exception ex) when (client.IsFileNotFound(ex))
        {
          throw new E2bFileNotFoundException($"Sandbox file not found: {path}", ex);
        }
      });
  }

  public async Task<SandboxDescriptor?> DescribeAsync(string id, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsGetInfo)
      throw new InvalidOperationException("E2B client does not expose getInfo(); cannot describe a sandbox");

    E2bSandboxInfo info;
    try
    {
      info = await snapshotGate.AfterSnapshotsAsync(id, () => client.GetInfoAsync(id, cancel));
    }
    catch (Exception ex) when (IsSandboxNotFound(client, ex))
    {
      return null;
    }

    var startedAt = ToIso(info.StartedAt);
    var labels = info.Metadata ?? new Dictionary<string, string>(StringComparer.Ordinal);
    return new SandboxDescriptor(
      Id: string.IsNullOrEmpty(info.SandboxId) ? id : info.SandboxId,
      ProjectId: labels.GetValueOrDefault("projectId"),
      Status: ToCoreStatus(info.State),
      Labels: labels,
      CreatedAt: startedAt,
      StartedAt: startedAt,
      TemplateRef: info.TemplateId,
      VolumeName: info.VolumeMounts is { Count: > 0 } ? info.VolumeMounts[0].Name : null,
      Ports: []);
  }

  private static async Task<TResult[]> MapWithConcurrencyAsync<TItem, TResult>(
    IReadOnlyList<TItem> items,
    int limit,
    Func<TItem, Task<TResult>> fn)
  {
    var output = new TResult[items.Count];
    if (items.Count == 0) return output;
    var next = -1;
    var failed = 0;

    async Task WorkerAsync()
    {
      while (Volatile.Read(ref failed) == 0)
      {
        var idx = Interlocked.Increment(ref next);
        if (idx >= items.Count) return;
        try
        {
          output[idx] = await fn(items[idx]);
        }
        catch
        {
          Volatile.Write(ref failed, 1);
          throw;
        }
      }
    }

    var workerCount = Math.Min(limit, items.Count);
    var workers = new Task[workerCount];
    for (var i = 0; i < workerCount; i++) workers[i] = WorkerAsync();
    await Task.WhenAll(workers);
    return output;
  }

  public async Task<IReadOnlyList<ICodeSandbox>> ListAsync(string userId, CancellationToken cancel = default)
  {
    _ = userId;
    var client = RequireClient();
    var (items, snapshotIds) = await snapshotGate.ObserveSnapshotListingAsync(() => client.ListAsync(cancel));
    var handles = await MapWithConcurrencyAsync(items, ListConnectConcurrency, async item =>
    {
      if (item.State == "paused")
      {
        if (!snapshotIds.Contains(item.SandboxId) || !client.SupportsGetInfo) return null;
        var desc = await DescribeAsync(item.SandboxId, cancel);
        if (desc?.Status != "running") return null;
      }
      return await ConnectHandleAsync(item.SandboxId, resetDeadline: false, cancel);
    });
    return handles.Where(static h => h is not null).Cast<ICodeSandbox>().ToArray();
  }

  public async Task DestroyAsync(string id, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (client.SupportsKillById)
    {
      await snapshotGate.AfterSnapshotsAsync(id, () => client.KillAsync(id, cancel));
      return;
    }
    var sbx = await snapshotGate.AfterSnapshotsAsync(id, async () =>
    {
      try { return await client.ConnectAsync(id, null, cancel); }
      catch { return null; }
    });
    if (sbx is not null)
    {
      await snapshotGate.AfterSnapshotsAsync(id, async () =>
      {
        await sbx.KillAsync(cancel);
        return 0;
      });
    }
  }

  // -------------------------------------------------------------------------
  // Volumes
  // -------------------------------------------------------------------------

  private async Task<E2bVolume?> FindVolumeAsync(string name, CancellationToken cancel)
  {
    var client = RequireClient();
    if (!client.SupportsVolumes)
      throw new InvalidOperationException("E2B client does not expose the volume API");
    var volumes = await client.ListVolumesAsync(cancel);
    return volumes.FirstOrDefault(v => v.Name == name);
  }

  public async Task CreateVolumeAsync(string name, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsVolumes)
      throw new InvalidOperationException("E2B client does not expose the volume API");
    if (await FindVolumeAsync(name, cancel) is not null) return;
    try
    {
      await client.CreateVolumeAsync(name, cancel);
    }
    catch
    {
      E2bVolume? existing = null;
      try { existing = await FindVolumeAsync(name, cancel); }
      catch { /* fall through and rethrow original error */ }
      if (existing is not null) return;
      throw;
    }
  }

  public async Task RemoveVolumeAsync(string name, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsVolumes)
      throw new InvalidOperationException("E2B client does not expose the volume API");
    var vol = await FindVolumeAsync(name, cancel);
    if (vol is null) return;
    await client.DestroyVolumeAsync(vol.VolumeId, cancel);
  }

  public async Task<bool> VolumeExistsAsync(string name, CancellationToken cancel = default) =>
    await FindVolumeAsync(name, cancel) is not null;

  public async Task<IReadOnlyList<SandboxVolumeInfo>> ListVolumesAsync(ListVolumesOptions? options = null, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsVolumes)
      throw new InvalidOperationException("E2B client does not expose the volume API");
    var volumesTask = client.ListVolumesAsync(cancel);
    var sandboxesTask = client.ListAsync(cancel);
    await Task.WhenAll(volumesTask, sandboxesTask);
    var volumes = await volumesTask;
    var sandboxes = await sandboxesTask;

    var attachedNames = new HashSet<string>(StringComparer.Ordinal);
    foreach (var sbx in sandboxes)
    {
      if (sbx.VolumeMounts is null) continue;
      foreach (var m in sbx.VolumeMounts) attachedNames.Add(m.Name);
    }

    var result = new List<SandboxVolumeInfo>();
    foreach (var v in volumes)
    {
      if (!string.IsNullOrEmpty(options?.NamePrefix) && !v.Name.StartsWith(options.NamePrefix, StringComparison.Ordinal)) continue;
      var attached = attachedNames.Contains(v.Name);
      if (options?.Attached is not null && options.Attached.Value != attached) continue;
      result.Add(new SandboxVolumeInfo(v.Name, attached, null, null));
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Templates (Snapshots)
  // -------------------------------------------------------------------------

  public async Task<SandboxTemplate> CommitTemplateAsync(CommitTemplateOptions options, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsSnapshots)
      throw new InvalidOperationException("E2B client does not expose the snapshot API");
    var snapshot = await snapshotGate.WithSnapshotGateAsync(options.SandboxId, async () =>
    {
      if (options.CapturePaths is { Count: > 0 } && client.SupportsGetInfo)
      {
        var info = await client.GetInfoAsync(options.SandboxId, cancel);
        foreach (var mount in info.VolumeMounts ?? [])
        {
          var shadowed = options.CapturePaths.FirstOrDefault(p => p == mount.Path || p.StartsWith(mount.Path + "/", StringComparison.Ordinal));
          if (shadowed is not null)
          {
            throw new InvalidOperationException(
              $"Cannot capture \"{shadowed}\" into an E2B snapshot: it is on the mounted volume \"{mount.Name}\", which the snapshot does not image");
          }
        }
      }
      return await client.CreateSnapshotAsync(options.SandboxId, options.TemplateId, cancel);
    });
    return new SandboxTemplate(
      Id: options.TemplateId,
      Ref: snapshot.SnapshotId,
      CreatedAt: clock.GetUtcNow().UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
      SizeBytes: null,
      InUse: true,
      Label: options.Label);
  }

  public async Task<SandboxTemplate?> GetTemplateAsync(string templateId, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsSnapshots)
      throw new InvalidOperationException("E2B client does not expose the snapshot API");
    var found = await client.ListSnapshotsAsync(templateId, limit: 1, cancel);
    if (found.Count == 0) return null;
    var snapshot = found[0];
    var sandboxes = await client.ListAsync(cancel);
    return new SandboxTemplate(
      Id: templateId,
      Ref: snapshot.SnapshotId,
      CreatedAt: "",
      SizeBytes: null,
      InUse: sandboxes.Any(s => s.Name == templateId));
  }

  public async Task<IReadOnlyList<SandboxTemplate>> ListTemplatesAsync(ListTemplatesOptions? options = null, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsSnapshots)
      throw new InvalidOperationException("E2B client does not expose the snapshot API");
    var snapsTask = client.ListSnapshotsAsync(null, null, cancel);
    var sbxsTask = client.ListAsync(cancel);
    await Task.WhenAll(snapsTask, sbxsTask);
    var snapshots = await snapsTask;
    var sandboxes = await sbxsTask;
    var inUseNames = new HashSet<string>(sandboxes.Where(s => !string.IsNullOrEmpty(s.Name)).Select(s => s.Name!), StringComparer.Ordinal);

    var result = new List<SandboxTemplate>();
    foreach (var snap in snapshots)
    {
      var id = BareSnapshotName(snap);
      if (!string.IsNullOrEmpty(options?.IdPrefix) && !id.StartsWith(options.IdPrefix, StringComparison.Ordinal)) continue;
      result.Add(new SandboxTemplate(id, snap.SnapshotId, "", null, inUseNames.Contains(id)));
    }
    return result;
  }

  public async Task RemoveTemplateAsync(string templateId, CancellationToken cancel = default)
  {
    var client = RequireClient();
    if (!client.SupportsSnapshots)
      throw new InvalidOperationException("E2B client does not expose the snapshot API");
    var template = await GetTemplateAsync(templateId, cancel);
    if (template is null) return;
    if (template.InUse)
      throw new InvalidOperationException($"Refusing to delete template \"{templateId}\": a sandbox is currently running from it");
    await client.DeleteSnapshotAsync(template.Ref, cancel);
  }

  // -------------------------------------------------------------------------
  // Egress verification
  // -------------------------------------------------------------------------

  public async Task<EgressVerdict> VerifyEgressAsync(CancellationToken cancel = default)
  {
    ICodeSandbox handle;
    try
    {
      handle = await CreateSandboxAsync(
        new SandboxConfig(ProjectId: $"egress-probe-{clock.GetUtcNow().ToUnixTimeMilliseconds()}", Env: new Dictionary<string, string>()),
        "kill",
        cancel);
    }
    catch (Exception ex)
    {
      return new EgressVerdict(
        State: "inconclusive",
        Detail: $"Could not create a probe sandbox: {ex.Message}",
        Remediation: "Check E2B_API_KEY and account capacity.");
    }

    var verdict = await ProbeEgressAsync((E2bCodeSandbox)handle, cancel);
    var leaked = await DestroyProbeAsync(handle.Id);
    return leaked is not null ? verdict with { Detail = $"{verdict.Detail} {leaked}" } : verdict;
  }

  private async Task<string?> DestroyProbeAsync(string id)
  {
    Exception? lastError = null;
    for (var attempt = 0; attempt < 2; attempt++)
    {
      try
      {
        await DestroyAsync(id, CancellationToken.None);
        return null;
      }
      catch (Exception ex)
      {
        lastError = ex;
      }
    }
    return $"(The probe sandbox {id} could not be destroyed and is left behind: {lastError?.Message}.)";
  }

  private async Task<EgressVerdict> ProbeEgressAsync(E2bCodeSandbox handle, CancellationToken cancel)
  {
    Exception? policyError = null;
    try
    {
      var domainParts = EgressProbeAllow.Split('.');
      var wildcard = $"*.{string.Join(".", domainParts[^2..])}";
      await handle.ApplyNetworkAsync([EgressProbeAllow, wildcard], false, cancel);
    }
    catch (Exception ex)
    {
      policyError = ex;
    }

    try
    {
      async Task<string> CodeAsync(string host)
      {
        var res = await handle.ExecAsync($"curl -s -o /dev/null -m 8 -w '%{{http_code}}' https://{host}/", null, cancel);
        return res.Stdout.Trim();
      }

      var allowedTask = CodeAsync(EgressProbeAllow);
      var deniedHostTask = CodeAsync(EgressProbeDeny);
      var deniedIpTask = CodeAsync("1.1.1.1");
      await Task.WhenAll(allowedTask, deniedHostTask, deniedIpTask);

      var verdict = ClassifyEgressProbe(new E2bEgressProbeCodes(await allowedTask, await deniedHostTask, await deniedIpTask));
      if (policyError is not null && verdict.State != "open")
      {
        return new EgressVerdict(
          State: "inconclusive",
          Detail: $"Egress probe ran, but its deny-by-default policy could not be applied, so the observation cannot be attributed to one: {policyError.Message}",
          Remediation: "Check the E2B account/SDK supports network policy (updateNetwork), then re-probe.");
      }
      return verdict;
    }
    catch (Exception ex)
    {
      return new EgressVerdict("inconclusive", $"Egress probe could not run: {ex.Message}");
    }
  }

  // Explicit IAgentSandboxProvider bridge
  async Task<IAgentSandbox> IAgentSandboxProvider.CreateAsync(AgentSandboxConfig config, CancellationToken cancel)
  {
    var sbx = await CreateAsync(new SandboxConfig(ProjectId: config.ProjectId, Env: config.Env, Labels: config.Labels), cancel);
    return (IAgentSandbox)sbx;
  }

  // -------------------------------------------------------------------------
  // E2B Sandbox Handle
  // -------------------------------------------------------------------------

  private sealed class E2bCodeSandbox :
    ICodeSandbox,
    ISpawnCapableSandbox,
    IBinaryFileSandbox,
    IHibernatableSandbox,
    IArchiveExportSandbox,
    IArchiveImportSandbox,
    IExpiringArchiveExportSandbox,
    INetworkPolicySandbox,
    IKeepAliveSandbox,
    INetworkCapableAgentSandbox
  {
    private readonly E2bCodeSandboxProvider provider;
    private readonly IE2bSandboxClient client;
    private readonly int previewPort;
    private readonly int timeoutMs;
    private IE2bSandboxHandle sbx;

    public string Id { get; }
    public string Status { get; private set; } = "running";
    public string PreviewUrl { get; private set; }

    public E2bCodeSandbox(
      E2bCodeSandboxProvider provider,
      IE2bSandboxHandle sbx,
      IE2bSandboxClient client,
      int previewPort,
      int timeoutMs)
    {
      this.provider = provider;
      this.sbx = sbx;
      this.client = client;
      this.previewPort = previewPort;
      this.timeoutMs = timeoutMs;
      Id = sbx.SandboxId;
      PreviewUrl = GetPreviewUrl();
    }

    private Task<T> CallAsync<T>(Func<IE2bSandboxHandle, Task<T>> fn) =>
      provider.snapshotGate.AfterSnapshotsAsync(Id, () => fn(sbx));

    public string GetPreviewUrl(int? port = null) =>
      $"https://{sbx.GetHost(port ?? previewPort)}";

    public Task StartAsync(CancellationToken cancel = default) => WakeAsync(cancel);
    public Task StopAsync(CancellationToken cancel = default) => SleepAsync(cancel);
    public async Task SleepAsync(CancellationToken cancel = default) => await HibernateAsync(cancel);
    public async Task WakeAsync(CancellationToken cancel = default) => await ResumeAsync(cancel);

    public async Task<HibernationOutcome> HibernateAsync(CancellationToken cancel = default)
    {
      var paused = await CallAsync(handle =>
      {
        if (!handle.SupportsPause)
          throw new InvalidOperationException("hibernate: this e2b SDK build exposes neither pause() nor betaPause(); the sandbox is still running");
        return handle.PauseAsync(cancel);
      });
      Status = "sleeping";
      return new HibernationOutcome(
        ProcessesPreserved: true,
        Mechanism: "pause",
        Detail: paused ? null : "the sandbox was already paused");
    }

    public async Task<HibernationOutcome> ResumeAsync(CancellationToken cancel = default)
    {
      sbx = await provider.snapshotGate.AfterSnapshotsAsync(Id, () => client.ConnectAsync(Id, timeoutMs, cancel));
      Status = "running";
      PreviewUrl = GetPreviewUrl();
      return new HibernationOutcome(true, "resume");
    }

    private async Task<bool> IsProcessAliveAsync(int pid, CancellationToken cancel)
    {
      try
      {
        var probe = await CallAsync(h => h.RunCommandBackgroundAsync(
          $"kill -0 {pid} 2>/dev/null && echo MOL_ALIVE || echo MOL_GONE",
          new E2bCommandRunOptions(TimeoutMs: 10_000, Background: true),
          cancel));
        var res = await probe.WaitAsync(cancel);
        return !res.Stdout.Contains("MOL_GONE", StringComparison.Ordinal);
      }
      catch
      {
        return true;
      }
    }

    private static async Task<(bool Settled, SandboxExecResult? Result)> RaceWaitAsync(Task<SandboxExecResult> waitTask, int windowMs, CancellationToken cancel)
    {
      using var timerCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      var timer = Task.Delay(windowMs, timerCts.Token);
      var winner = await Task.WhenAny(waitTask, timer);
      timerCts.Cancel();
      if (winner == waitTask) return (true, await waitTask);
      cancel.ThrowIfCancellationRequested();
      return (false, null);
    }

    private async Task<SandboxExecResult> WaitForCommandAsync(IE2bCommandHandle handle, CancellationToken cancel)
    {
      var finished = handle.WaitAsync(cancel);
      var (settled, raced) = await RaceWaitAsync(finished, provider.settleProbeMs, cancel);
      if (settled) return raced!;

      if (await IsProcessAliveAsync(handle.Pid, cancel))
        return await finished;

      var (graceSettled, reported) = await RaceWaitAsync(finished, provider.exitReportGraceMs, cancel);
      if (graceSettled) return reported!;
      if (handle.ExitCode.HasValue)
        return new SandboxExecResult(handle.Stdout ?? "", handle.Stderr ?? "", handle.ExitCode.Value);

      var unknownNote =
        $"e2b: exit code unknown — the started process (pid {handle.Pid}) is gone but its " +
        "output stream is still held, so its real outcome cannot be observed; reporting failure";
      var stderr = string.IsNullOrEmpty(handle.Stderr) ? unknownNote : $"{handle.Stderr}\n{unknownNote}";
      return new SandboxExecResult(handle.Stdout ?? "", stderr, ExitCodeUnknown);
    }

    public async Task<SandboxExecResult> ExecAsync(string command, SandboxExecOptions? opts = null, CancellationToken cancel = default)
    {
      try
      {
        var handle = await CallAsync(h => h.RunCommandBackgroundAsync(
          command,
          new E2bCommandRunOptions(Cwd: opts?.Cwd, TimeoutMs: opts?.Timeout, Envs: opts?.Env, Background: true),
          cancel));
        return await WaitForCommandAsync(handle, cancel);
      }
      catch (E2bCommandExitException ex)
      {
        return ex.Result;
      }
    }

    public async Task<ISandboxSpawnHandle> SpawnAsync(string command, SandboxSpawnOptions? opts = null, CancellationToken cancel = default)
    {
      var stdoutListeners = new List<Action<string>>();
      var stderrListeners = new List<Action<string>>();
      var stdoutBacklog = new List<string>();
      var stderrBacklog = new List<string>();
      var closeListeners = new List<Action>();
      var gate = new Lock();
      var closed = false;

      void FireClose()
      {
        Action[] snapshot;
        lock (gate)
        {
          if (closed) return;
          closed = true;
          snapshot = [.. closeListeners];
        }
        foreach (var cb in snapshot) cb();
      }

      void Emit(List<Action<string>> listeners, List<string> backlog, string data)
      {
        Action<string>[]? snapshot;
        lock (gate)
        {
          if (listeners.Count == 0)
          {
            backlog.Add(data);
            return;
          }
          snapshot = [.. listeners];
        }
        foreach (var cb in snapshot) cb(data);
      }

      void Subscribe(List<Action<string>> listeners, List<string> backlog, Action<string> cb)
      {
        string[]? replay = null;
        lock (gate)
        {
          listeners.Add(cb);
          if (listeners.Count == 1 && backlog.Count > 0)
          {
            replay = [.. backlog];
            backlog.Clear();
          }
        }
        if (replay is not null)
        {
          foreach (var chunk in replay) cb(chunk);
        }
      }

      IE2bCommandHandle handle;
      var pty = sbx.Pty;
      int? ptyPid = null;

      if (opts?.Pty is not null)
      {
        if (pty is null)
          throw new InvalidOperationException("E2B SDK build does not expose a pty module; cannot spawn a terminal");
        var envs = new Dictionary<string, string>(StringComparer.Ordinal);
        if (opts.Env is not null)
        {
          foreach (var (k, v) in opts.Env) envs[k] = v;
        }
        envs["MOL_CODE_SANDBOX_PTY_COMMAND"] = command;
        handle = await provider.snapshotGate.AfterSnapshotsAsync(Id, () => pty.CreateAsync(new E2bPtyCreateOptions(
          Cols: opts.Pty.Cols,
          Rows: opts.Pty.Rows,
          OnData: data => Emit(stdoutListeners, stdoutBacklog, Encoding.UTF8.GetString(data)),
          Cwd: opts.Cwd,
          Envs: envs,
          TimeoutMs: opts.Timeout ?? DefaultPtyTimeoutMs), cancel));
        ptyPid = handle.Pid;
        try
        {
          var launchBytes = Encoding.UTF8.GetBytes(
            "mol_pty_command=\"$MOL_CODE_SANDBOX_PTY_COMMAND\"; unset MOL_CODE_SANDBOX_PTY_COMMAND; exec /bin/sh -c \"$mol_pty_command\"\n");
          await provider.snapshotGate.AfterSnapshotsAsync(Id, async () =>
          {
            await pty.SendInputAsync(ptyPid.Value, launchBytes, cancel);
            return 0;
          });
        }
        catch
        {
          try { await provider.snapshotGate.AfterSnapshotsAsync(Id, () => pty.KillAsync(ptyPid.Value, CancellationToken.None)); }
          catch { /* best-effort cleanup */ }
          throw;
        }
      }
      else
      {
        handle = await CallAsync(h => h.RunCommandBackgroundAsync(command, new E2bCommandRunOptions(
          Cwd: opts?.Cwd,
          TimeoutMs: opts?.Timeout ?? DefaultSpawnTimeoutMs,
          Envs: opts?.Env,
          Background: true,
          Stdin: true,
          OnStdout: d => Emit(stdoutListeners, stdoutBacklog, d),
          OnStderr: d => Emit(stderrListeners, stderrBacklog, d)), cancel));
      }

      _ = handle.WaitAsync(CancellationToken.None).ContinueWith(_ => FireClose(), TaskScheduler.Default);

      return new E2bSpawnHandle(
        supportsResize: ptyPid.HasValue,
        write: data =>
        {
          _ = provider.snapshotGate.AfterSnapshotsAsync(Id, async () =>
          {
            if (ptyPid.HasValue && pty is not null)
              await pty.SendInputAsync(ptyPid.Value, Encoding.UTF8.GetBytes(data), CancellationToken.None);
            else
              await handle.SendStdinAsync(data, CancellationToken.None);
            return 0;
          }).ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
        },
        onStdout: cb => Subscribe(stdoutListeners, stdoutBacklog, cb),
        onStderr: cb => Subscribe(stderrListeners, stderrBacklog, cb),
        onClose: cb =>
        {
          bool isClosed;
          lock (gate)
          {
            closeListeners.Add(cb);
            isClosed = closed;
          }
          if (isClosed) cb();
        },
        kill: () =>
        {
          _ = provider.snapshotGate.AfterSnapshotsAsync(Id, async () =>
          {
            if (ptyPid.HasValue && pty is not null) await pty.KillAsync(ptyPid.Value, CancellationToken.None);
            else await handle.KillAsync(CancellationToken.None);
            return 0;
          }).ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
        },
        resize: size =>
        {
          if (!ptyPid.HasValue || pty is null) return;
          _ = provider.snapshotGate.AfterSnapshotsAsync(Id, async () =>
          {
            await pty.ResizeAsync(ptyPid.Value, size, CancellationToken.None);
            return 0;
          }).ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
        });
    }

    public Task<string> ReadFileAsync(string path, CancellationToken cancel = default) =>
      CallAsync(h => h.ReadFileAsync(path, cancel));

    public async Task WriteFileAsync(string path, string content, CancellationToken cancel = default) =>
      await CallAsync(async h => { await h.WriteFileAsync(path, content, cancel); return 0; });

    public Task<byte[]> ReadFileBytesAsync(string path, CancellationToken cancel = default) =>
      CallAsync(h => h.ReadFileBytesAsync(path, null, cancel));

    public async Task WriteFileBytesAsync(string path, byte[] data, CancellationToken cancel = default) =>
      await CallAsync(async h => { await h.WriteFileBytesAsync(path, data, cancel); return 0; });

    public async Task<IReadOnlyList<SandboxDirEntry>> ReadDirAsync(string path, CancellationToken cancel = default)
    {
      var dirPath = path.EndsWith('/') ? path : $"{path}/";
      var result = await ExecAsync($"ls -la --time-style=+%s {CodeSandboxSupport.ShellQuote(dirPath)}", null, cancel);
      if (result.ExitCode != 0)
        throw new IOException($"Failed to list {path}: {(string.IsNullOrEmpty(result.Stderr) ? $"exit {result.ExitCode}" : result.Stderr)}");
      return CodeSandboxSupport.ParseLsLaOutput(result.Stdout, includeSizeForDirs: true);
    }

    public async Task DeleteFileAsync(string path, CancellationToken cancel = default) =>
      await CallAsync(async h => { await h.RemoveFileAsync(path, cancel); return 0; });

    public Action OnFileChange(Action<FileChangeEvent> cb)
    {
      _ = cb;
      return static () => { };
    }

    private async Task<SandboxExecResult> RunCommandInlineAsync(string cmd, int runTimeoutMs, CancellationToken cancel)
    {
      try
      {
        return await CallAsync(h => h.RunCommandAsync(cmd, new E2bCommandRunOptions(TimeoutMs: runTimeoutMs), cancel));
      }
      catch (E2bCommandExitException ex)
      {
        return ex.Result;
      }
    }

    public async Task ImportFilesAsync(string path, IAsyncEnumerable<byte[]> archive, CancellationToken cancel = default)
    {
      var tag = $"{provider.clock.GetUtcNow().ToUnixTimeMilliseconds():x}-{Guid.NewGuid().ToString("N")[..6]}";
      var tarPath = $"/tmp/mol-import-{tag}.tar";
      var piecePath = $"{tarPath}.piece";
      var pending = new MemoryStream();
      var pieces = 0;

      async Task FlushAsync()
      {
        if (pending.Length == 0) return;
        var piece = pending.ToArray();
        pending.SetLength(0);
        await CallAsync(async h => { await h.WriteFileBytesAsync(piecePath, piece, cancel); return 0; });
        var r = await RunCommandInlineAsync($"cat {piecePath} {(pieces == 0 ? ">" : ">>")} {tarPath} && rm -f {piecePath}", 120_000, cancel);
        if (r.ExitCode != 0)
        {
          var stderr = r.Stderr.Length > 300 ? r.Stderr[..300] : r.Stderr;
          throw new InvalidOperationException($"importFiles: spooling the archive failed ({r.ExitCode}): {stderr}");
        }
        pieces++;
      }

      try
      {
        await foreach (var chunk in archive.WithCancellation(cancel))
        {
          var offset = 0;
          while (offset < chunk.Length)
          {
            var room = ImportPieceBytes - (int)pending.Length;
            var take = Math.Min(room, chunk.Length - offset);
            pending.Write(chunk, offset, take);
            offset += take;
            if (pending.Length >= ImportPieceBytes) await FlushAsync();
          }
        }
        await FlushAsync();
        if (pieces == 0)
        {
          var created = await RunCommandInlineAsync($": > {tarPath}", 30_000, cancel);
          if (created.ExitCode != 0)
          {
            var stderr = created.Stderr.Length > 300 ? created.Stderr[..300] : created.Stderr;
            throw new InvalidOperationException($"importFiles: creating the empty archive failed ({created.ExitCode}): {stderr}");
          }
        }
        var r = await RunCommandInlineAsync(
          $"mkdir -p {CodeSandboxSupport.ShellQuote(path)} && tar xf {tarPath} -C {CodeSandboxSupport.ShellQuote(path)} --no-same-owner --no-same-permissions",
          300_000,
          cancel);
        if (r.ExitCode != 0)
        {
          var stderr = r.Stderr.Length > 300 ? r.Stderr[..300] : r.Stderr;
          throw new InvalidOperationException($"importFiles: tar extract failed ({r.ExitCode}): {stderr}");
        }
      }
      finally
      {
        pending.Dispose();
        try { await CallAsync(h => h.RunCommandAsync($"rm -f {tarPath} {piecePath}", new E2bCommandRunOptions(TimeoutMs: 30_000), CancellationToken.None)); }
        catch { /* best-effort cleanup */ }
      }
    }

    public async Task<IAsyncEnumerable<byte[]>> ExportFilesAsync(string path, CancellationToken cancel = default)
    {
      var trimmed = path.TrimEnd('/');
      var slash = trimmed.LastIndexOf('/');
      var parent = slash <= 0 ? "/" : trimmed[..slash];
      var name = slash >= 0 ? trimmed[(slash + 1)..] : "";
      if (!trimmed.StartsWith('/') || string.IsNullOrEmpty(name))
        throw new ArgumentException($"exportFiles: path must be an absolute directory below \"/\" (got \"{path}\")");

      var tarPath = $"/tmp/mol-export-{provider.clock.GetUtcNow().ToUnixTimeMilliseconds():x}-{Guid.NewGuid().ToString("N")[..6]}.tar";
      byte[] bytes;
      try
      {
        var r = await RunCommandInlineAsync(
          $"tar cf {tarPath} -C {CodeSandboxSupport.ShellQuote(parent)} {CodeSandboxSupport.ShellQuote(name)}",
          300_000,
          cancel);
        if (r.ExitCode != 0)
        {
          var stderr = r.Stderr.Length > 300 ? r.Stderr[..300] : r.Stderr;
          throw new InvalidOperationException($"exportFiles: tar create failed ({r.ExitCode}): {stderr}");
        }
        bytes = await CallAsync(h => h.ReadFileBytesAsync(tarPath, ExportReadTimeoutMs, cancel));
      }
      finally
      {
        try { await CallAsync(h => h.RunCommandAsync($"rm -f {tarPath}", new E2bCommandRunOptions(TimeoutMs: 20_000), CancellationToken.None)); }
        catch { /* best-effort cleanup */ }
      }
      return CodeSandboxSupport.SingleChunkAsync(bytes, cancel);
    }

    public async Task<SandboxArchiveDownload> ExportArchiveAsync(string path, SandboxArchiveExportOptions options, CancellationToken cancel = default)
    {
      var trimmed = path.TrimEnd('/');
      var slash = trimmed.LastIndexOf('/');
      var parent = slash <= 0 ? "/" : trimmed[..slash];
      var name = slash >= 0 ? trimmed[(slash + 1)..] : "";
      if (!trimmed.StartsWith('/') || string.IsNullOrEmpty(name) || name is "." or "..")
        throw new ArgumentException("exportArchive: path must be an absolute directory below \"/\"");

      var maxArchiveBytes = options.MaxArchiveBytes ?? options.MaxBytes;
      if (options.MaxBytes <= 0 || maxArchiveBytes <= 0 || options.TimeoutMs <= 0)
        throw new ArgumentException("exportArchive: positive size and timeout limits are required");

      var deadline = provider.clock.GetUtcNow().ToUnixTimeMilliseconds() + options.TimeoutMs;
      var archivePath = $"/tmp/mol-export-{Guid.NewGuid():D}.tar.gz";
      var disposed = false;

      async Task DisposeScratchAsync()
      {
        if (disposed) return;
        try
        {
          await DeleteFileAsync(archivePath, CancellationToken.None);
          disposed = true;
        }
        catch
        {
          throw new InvalidOperationException("exportArchive: source scratch cleanup failed");
        }
      }

      try
      {
        await CallAsync(h =>
        {
          if (!h.SupportsDownloadUrl) throw new InvalidOperationException("expiring file downloads unavailable");
          return Task.FromResult(0);
        });

        var seconds = (options.TimeoutMs / 1000.0).ToString(CultureInfo.InvariantCulture);
        var script = string.Join('\n',
        [
          "set -e",
          $"archive={CodeSandboxSupport.ShellQuote(archivePath)}",
          "trap 'rm -f \"$archive\"' EXIT",
          "trap 'exit 124' HUP INT TERM",
          $"bytes=$(du -sb -- {CodeSandboxSupport.ShellQuote(trimmed)})",
          "bytes=${bytes%%[!0-9]*}",
          $"[ \"$bytes\" -le {options.MaxBytes} ] || exit 65",
          $"tar -czf \"$archive\" -C {CodeSandboxSupport.ShellQuote(parent)} -- {CodeSandboxSupport.ShellQuote(name)}",
          $"[ \"$(stat -c %s \"$archive\")\" -le {maxArchiveBytes} ] || exit 65",
          "trap - EXIT"
        ]);

        var result = await RunCommandInlineAsync(
          $"timeout --signal=TERM {seconds}s sh -c {CodeSandboxSupport.ShellQuote(script)}",
          options.TimeoutMs + 5_000,
          cancel);
        if (result.ExitCode != 0) throw new InvalidOperationException("archive preparation failed");

        var ttl = (int)Math.Floor((deadline - provider.clock.GetUtcNow().ToUnixTimeMilliseconds()) / 1000.0);
        if (ttl < 1) throw new InvalidOperationException("archive preparation exhausted the deadline");

        var url = await CallAsync(h => h.GetDownloadUrlAsync(archivePath, ttl, cancel));
        if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed) || parsed.Scheme != "https")
          throw new InvalidOperationException("expiring file downloads unavailable");

        var queryParams = ParseQuery(parsed.Query);
        var sig = queryParams.GetValueOrDefault("signature");
        var expRaw = queryParams.GetValueOrDefault("signature_expiration");
        if (string.IsNullOrEmpty(sig) || !long.TryParse(expRaw, NumberStyles.None, CultureInfo.InvariantCulture, out var expSec))
          throw new InvalidOperationException("expiring file downloads unavailable");

        var expiresAt = expSec * 1000L;
        var now = provider.clock.GetUtcNow().ToUnixTimeMilliseconds();
        if (expiresAt <= now || expiresAt > deadline)
          throw new InvalidOperationException("expiring file downloads unavailable");

        return new SandboxArchiveDownload(url, expiresAt, DisposeScratchAsync);
      }
      catch
      {
        try { await DisposeScratchAsync(); }
        catch { /* ephemeral scratch only */ }
        throw new InvalidOperationException("exportArchive: archive preparation or signed read unavailable");
      }
    }

    private static Dictionary<string, string> ParseQuery(string query)
    {
      var map = new Dictionary<string, string>(StringComparer.Ordinal);
      foreach (var pair in query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
      {
        var eq = pair.IndexOf('=');
        if (eq <= 0) continue;
        map[Uri.UnescapeDataString(pair[..eq])] = Uri.UnescapeDataString(pair[(eq + 1)..]);
      }
      return map;
    }

    public async Task KeepAliveAsync(int ms, CancellationToken cancel = default) =>
      await CallAsync(async h => { await h.SetTimeoutAsync(ms, cancel); return 0; });

    public async Task ApplyNetworkAsync(IReadOnlyList<string> allowOut, bool open = false, CancellationToken cancel = default)
    {
      await CallAsync(async h =>
      {
        if (open)
        {
          if (!h.SupportsUpdateNetwork)
          {
            throw new InvalidOperationException(
              "e2b: this SDK build exposes no updateNetwork(), so the public-internet policy " +
              "(private ranges denied) CANNOT be applied — refusing to report success");
          }
          await h.UpdateNetworkAsync(new E2bNetworkUpdateOptions(DenyOut: [.. NonPublicIpv4Cidrs]), cancel);
          return 0;
        }
        if (allowOut.Count == 0) return 0;
        if (!h.SupportsUpdateNetwork)
        {
          throw new InvalidOperationException(
            $"e2b: this SDK build exposes no updateNetwork(), so the egress allow-list " +
            $"({string.Join(", ", allowOut)}) CANNOT be applied — refusing to report success for a " +
            "sandbox whose outbound traffic is still unrestricted");
        }
        await h.UpdateNetworkAsync(new E2bNetworkUpdateOptions(AllowOut: [.. allowOut], DenyOut: [AllTraffic]), cancel);
        return 0;
      });
    }

    async Task<AgentExecResult> IAgentSandbox.ExecAsync(string command, AgentExecOptions? options, CancellationToken cancel)
    {
      var res = await ExecAsync(command, options is null ? null : new SandboxExecOptions(options.Cwd, options.Timeout, options.Env), cancel);
      return new AgentExecResult(res.Stdout, res.Stderr, res.ExitCode);
    }

    Task INetworkCapableAgentSandbox.ApplyNetworkAsync(string[] allowOut, CancellationToken cancel) =>
      ApplyNetworkAsync(allowOut, open: false, cancel);
  }

  private sealed class E2bSpawnHandle(
    bool supportsResize,
    Action<string> write,
    Action<Action<string>> onStdout,
    Action<Action<string>> onStderr,
    Action<Action> onClose,
    Action kill,
    Action<SandboxPtySize> resize) : ISandboxSpawnHandle
  {
    public bool SupportsResize => supportsResize;
    public void Write(string data) => write(data);
    public void OnStdout(Action<string> cb) => onStdout(cb);
    public void OnStderr(Action<string> cb) => onStderr(cb);
    public void OnClose(Action cb) => onClose(cb);
    public void Kill() => kill();
    public void Resize(SandboxPtySize size) => resize(size);
  }
}
