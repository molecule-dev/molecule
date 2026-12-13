using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using MailKit;
using MailKit.Net.Imap;
using MailKit.Search;
using MailKit.Security;
using MimeKit;

namespace Molecule.Api;

public sealed record ImapAuth(string User, string? Pass = null, string? AccessToken = null);

public sealed record ImapTlsOptions(bool RejectUnauthorized = true);

public sealed record ImapConfig(
  string Host,
  int Port,
  ImapAuth Auth,
  bool? Secure = null,
  ImapTlsOptions? Tls = null);

public sealed record ImapFolder(
  string Path,
  string Name,
  string Delimiter,
  bool Subscribed,
  string? SpecialUse = null);

public sealed record ImapAddress(string Address, string? Name = null);

public sealed record MessageSummary(
  uint Uid,
  IReadOnlyList<ImapAddress> From,
  IReadOnlyList<ImapAddress> To,
  string Subject,
  DateTimeOffset Date,
  bool HasAttachments,
  IReadOnlyList<string> Flags);

public sealed record ImapAttachment(
  string ContentType,
  byte[] Content,
  int Size,
  bool Inline,
  string? ContentId = null,
  string? Filename = null);

public sealed record FullMessage(
  uint Uid,
  IReadOnlyList<ImapAddress> From,
  IReadOnlyList<ImapAddress> To,
  string Subject,
  DateTimeOffset Date,
  IReadOnlyList<ImapAttachment> Attachments,
  IReadOnlyDictionary<string, object> Headers,
  IReadOnlyList<ImapAddress>? Cc = null,
  string? Text = null,
  string? Html = null);

public sealed record ListMessagesOptions(
  string Folder,
  int Limit = 50,
  int Offset = 0,
  DateTimeOffset? Since = null,
  string? Search = null);

public sealed class ImapException(string code, string message, Exception? inner = null)
  : Exception(message, inner)
{
  public string Code { get; } = code;
}

public sealed record ImapBodyNode(
  string? Part = null,
  string? Type = null,
  string? Encoding = null,
  string? Id = null,
  string? Disposition = null,
  IReadOnlyDictionary<string, string>? DispositionParameters = null,
  IReadOnlyDictionary<string, string>? Parameters = null,
  int Size = 0,
  IReadOnlyList<ImapBodyNode>? ChildNodes = null);

public sealed record DiscoveredPart(
  string Part,
  string Type,
  string? Encoding,
  string? Filename,
  string? ContentId,
  string? Disposition,
  bool Inline,
  int Size);

public interface IMoleculeImapClient : IAsyncDisposable
{
  Task<IReadOnlyList<ImapFolder>> ListFoldersAsync();
  Task SelectFolderAsync(string name);
  Task<IReadOnlyList<MessageSummary>> ListMessagesAsync(ListMessagesOptions options);
  Task<FullMessage> FetchMessageAsync(uint uid);
  Task MarkReadAsync(uint uid);
  Task MarkUnreadAsync(uint uid);
  Task MoveMessageAsync(uint uid, string toFolder);
  Task DeleteMessageAsync(uint uid);
  Task DisconnectAsync();
}

public static partial class ImapUtility
{
  [GeneratedRegex(@"^([!-9;-~]+):[\t ]?(.*)$")]
  private static partial Regex HeaderNameRegex();

  [GeneratedRegex(@"\r?\n[\t ]+")]
  private static partial Regex FoldedLineRegex();

  [GeneratedRegex(@"\r?\n")]
  private static partial Regex LineSplitRegex();

  public static Dictionary<string, object> ParseHeaders(string? raw)
  {
    var outMap = new Dictionary<string, object>(StringComparer.Ordinal);
    if (string.IsNullOrEmpty(raw)) return outMap;

    var unfolded = FoldedLineRegex().Replace(raw, " ");
    foreach (var line in LineSplitRegex().Split(unfolded))
    {
      if (line.Length == 0) continue;
      var m = HeaderNameRegex().Match(line);
      if (!m.Success) continue;
      var name = m.Groups[1].Value.ToLowerInvariant();
      var value = m.Groups[2].Value;
      if (!outMap.TryGetValue(name, out var existing))
        outMap[name] = value;
      else if (existing is List<string> list)
        list.Add(value);
      else
        outMap[name] = new List<string> { (string)existing, value };
    }
    return outMap;
  }

  public static Dictionary<string, object> ParseHeaders(byte[]? raw) =>
    raw is null ? new(StringComparer.Ordinal) : ParseHeaders(Encoding.UTF8.GetString(raw));

  public static IReadOnlyList<DiscoveredPart> FlattenBodyStructure(ImapBodyNode? root)
  {
    if (root is null) return [];
    List<DiscoveredPart> outList = [];
    WalkPart(root, outList, "1");
    return outList;
  }

  private static void WalkPart(ImapBodyNode node, List<DiscoveredPart> outList, string path)
  {
    if (node.ChildNodes is { Count: > 0 })
    {
      for (var i = 0; i < node.ChildNodes.Count; i++)
      {
        var childPath = path.Length == 0 ? (i + 1).ToString(CultureInfo.InvariantCulture) : $"{path}.{i + 1}";
        WalkPart(node.ChildNodes[i], outList, childPath);
      }
      return;
    }

    string? filename = null;
    if (node.DispositionParameters != null && node.DispositionParameters.TryGetValue("filename", out var df)) filename = df;
    else if (node.Parameters != null && node.Parameters.TryGetValue("name", out var pn)) filename = pn;

    var disposition = node.Disposition?.ToLowerInvariant();
    var inline = disposition == "inline" || (disposition is null && !string.IsNullOrEmpty(node.Id));
    var cid = !string.IsNullOrEmpty(node.Id) ? StripAngleBrackets(node.Id) : null;

    outList.Add(new DiscoveredPart(
      Part: node.Part ?? path,
      Type: (node.Type ?? "application/octet-stream").ToLowerInvariant(),
      Encoding: node.Encoding,
      Filename: filename,
      ContentId: cid,
      Disposition: disposition,
      Inline: inline,
      Size: node.Size));
  }

  private static string StripAngleBrackets(string value) =>
    value.StartsWith('<') && value.EndsWith('>') && value.Length >= 2 ? value[1..^1] : value;

  public static string? ClassifyTextPart(DiscoveredPart part)
  {
    if (part.Disposition == "attachment" || !string.IsNullOrEmpty(part.Filename)) return null;
    if (part.Type == "text/plain") return "text";
    if (part.Type == "text/html") return "html";
    return null;
  }

  public static bool IsAttachmentPart(DiscoveredPart part) =>
    part.Disposition == "attachment" || !string.IsNullOrEmpty(part.Filename) || !string.IsNullOrEmpty(part.ContentId);

  public static bool DetectHasAttachments(ImapBodyNode? root)
  {
    if (root is null) return false;
    var disp = root.Disposition?.ToLowerInvariant();
    string? filename = null;
    if (root.DispositionParameters != null && root.DispositionParameters.TryGetValue("filename", out var df)) filename = df;
    else if (root.Parameters != null && root.Parameters.TryGetValue("name", out var pn)) filename = pn;
    if (disp == "attachment") return true;
    if (!string.IsNullOrEmpty(filename) && disp != "inline") return true;
    if (root.ChildNodes != null)
      foreach (var child in root.ChildNodes)
        if (DetectHasAttachments(child)) return true;
    return false;
  }

  public static ImapFolder NormalizeFolder(string path, string? name = null, string? delimiter = null, bool subscribed = false, string? specialUse = null)
  {
    var delim = delimiter ?? "/";
    var segments = path.Split(delim);
    var resolvedName = name ?? (segments.Length > 0 ? segments[^1] : path);
    return new ImapFolder(path, resolvedName, delim, subscribed, specialUse);
  }

  public static string NormalizeSubject(string? raw) => raw?.Trim() ?? "";

  public static DateTimeOffset NormalizeDate(string? raw)
  {
    if (!string.IsNullOrWhiteSpace(raw) && DateTimeOffset.TryParse(raw, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dto))
      return dto;
    return DateTimeOffset.UnixEpoch;
  }

  public static async Task<IMoleculeImapClient> ConnectImapAsync(ImapConfig config, CancellationToken ct = default)
  {
    var client = new ImapClient();
    if (config.Tls?.RejectUnauthorized == false)
      client.ServerCertificateValidationCallback = (_, _, _, _) => true;

    try
    {
      var secure = config.Secure ?? (config.Port == 993);
      var socketOpts = secure ? SecureSocketOptions.SslOnConnect : SecureSocketOptions.StartTlsWhenAvailable;
      await client.ConnectAsync(config.Host, config.Port, socketOpts, ct);
      if (!string.IsNullOrEmpty(config.Auth.AccessToken))
        await client.AuthenticateAsync(new SaslMechanismOAuth2(config.Auth.User, config.Auth.AccessToken), ct);
      else
        await client.AuthenticateAsync(config.Auth.User, config.Auth.Pass ?? "", ct);
    }
    catch (AuthenticationException ex)
    {
      client.Dispose();
      throw new ImapException("auth-failed", $"IMAP auth-failed: {ex.Message}", ex);
    }
    catch (ImapCommandException ex) when (ex.Message.Contains("AUTHENTICATIONFAILED", StringComparison.OrdinalIgnoreCase)
      || ex.ResponseText.Contains("AUTHENTICATIONFAILED", StringComparison.OrdinalIgnoreCase))
    {
      client.Dispose();
      throw new ImapException("auth-failed", $"IMAP auth-failed: {ex.Message}", ex);
    }
    catch (Exception ex)
    {
      client.Dispose();
      throw new ImapException("connection-failed", $"IMAP connection-failed: {ex.Message}", ex);
    }

    return new MailKitImapClient(client);
  }

  private sealed class MailKitImapClient(ImapClient client) : IMoleculeImapClient
  {
    private bool connected = true;
    private IMailFolder? currentFolder;

    private void EnsureConnected()
    {
      if (!connected) throw new ImapException("not-connected", "IMAP client has been disconnected");
    }

    private IMailFolder EnsureFolder()
    {
      EnsureConnected();
      return currentFolder ?? throw new ImapException("no-folder-selected", "No IMAP folder selected — call selectFolder() first");
    }

    public async Task<IReadOnlyList<ImapFolder>> ListFoldersAsync()
    {
      EnsureConnected();
      try
      {
        var ns = client.PersonalNamespaces.Count > 0 ? client.PersonalNamespaces[0] : new FolderNamespace('/', "");
        var folders = await client.GetFoldersAsync(ns);
        return folders.Select(f =>
        {
          string? special = null;
          if (f.Attributes.HasFlag(FolderAttributes.Inbox)) special = "\\Inbox";
          else if (f.Attributes.HasFlag(FolderAttributes.Sent)) special = "\\Sent";
          else if (f.Attributes.HasFlag(FolderAttributes.Drafts)) special = "\\Drafts";
          else if (f.Attributes.HasFlag(FolderAttributes.Trash)) special = "\\Trash";
          else if (f.Attributes.HasFlag(FolderAttributes.Junk)) special = "\\Junk";
          else if (f.Attributes.HasFlag(FolderAttributes.Archive)) special = "\\Archive";
          else if (f.Attributes.HasFlag(FolderAttributes.All)) special = "\\All";
          else if (f.Attributes.HasFlag(FolderAttributes.Flagged)) special = "\\Flagged";
          return NormalizeFolder(f.FullName, f.Name, f.DirectorySeparator.ToString(), f.IsSubscribed, special);
        }).ToArray();
      }
      catch (Exception ex) { throw new ImapException("protocol-error", $"IMAP list folders failed: {ex.Message}", ex); }
    }

    public async Task SelectFolderAsync(string name)
    {
      EnsureConnected();
      try
      {
        var folder = await client.GetFolderAsync(name);
        await folder.OpenAsync(FolderAccess.ReadWrite);
        currentFolder = folder;
      }
      catch (FolderNotFoundException ex)
      {
        throw new ImapException("folder-not-found", $"Folder not found: {name}", ex);
      }
      catch (Exception ex)
      {
        if (ex.Message.Contains("nonexistent", StringComparison.OrdinalIgnoreCase) || ex.Message.Contains("no such mailbox", StringComparison.OrdinalIgnoreCase))
          throw new ImapException("folder-not-found", $"Folder not found: {name}", ex);
        throw new ImapException("protocol-error", $"IMAP open folder {name} failed: {ex.Message}", ex);
      }
    }

    public async Task<IReadOnlyList<MessageSummary>> ListMessagesAsync(ListMessagesOptions options)
    {
      EnsureConnected();
      if (currentFolder is null || currentFolder.FullName != options.Folder)
        await SelectFolderAsync(options.Folder);

      var folder = EnsureFolder();
      var limit = Math.Max(0, options.Limit);
      var offset = Math.Max(0, options.Offset);

      SearchQuery query = SearchQuery.All;
      if (options.Since.HasValue) query = query.And(SearchQuery.DeliveredAfter(options.Since.Value.UtcDateTime));
      if (!string.IsNullOrEmpty(options.Search)) query = query.And(SearchQuery.MessageContains(options.Search));

      IList<UniqueId> uids;
      try { uids = await folder.SearchAsync(query); }
      catch (Exception ex) { throw new ImapException("protocol-error", $"IMAP search messages failed: {ex.Message}", ex); }

      if (uids.Count == 0) return [];
      var sorted = uids.OrderBy(u => u.Id).ToArray();
      var end = Math.Max(0, sorted.Length - offset);
      var start = Math.Max(0, end - limit);
      var slice = sorted[start..end];
      if (slice.Length == 0) return [];

      IList<IMessageSummary> fetched;
      try
      {
        fetched = await folder.FetchAsync(slice, MessageSummaryItems.UniqueId | MessageSummaryItems.Envelope | MessageSummaryItems.Flags | MessageSummaryItems.BodyStructure | MessageSummaryItems.InternalDate);
      }
      catch (Exception ex) { throw new ImapException("protocol-error", $"IMAP fetch message summaries failed: {ex.Message}", ex); }

      return fetched
        .Select(m => new MessageSummary(
          Uid: m.UniqueId.Id,
          From: ConvertAddresses(m.Envelope?.From),
          To: ConvertAddresses(m.Envelope?.To),
          Subject: NormalizeSubject(m.Envelope?.Subject),
          Date: m.Envelope?.Date ?? m.InternalDate ?? DateTimeOffset.UnixEpoch,
          HasAttachments: m.Attachments.Any(),
          Flags: ConvertFlags(m.Flags)))
        .OrderByDescending(s => s.Uid)
        .ToArray();
    }

    public async Task<FullMessage> FetchMessageAsync(uint uid)
    {
      var folder = EnsureFolder();
      MimeMessage msg;
      try { msg = await folder.GetMessageAsync(new UniqueId(uid)); }
      catch (MessageNotFoundException)
      {
        throw new ImapException("message-not-found", $"Message uid={uid} not found");
      }
      catch (Exception ex)
      {
        throw new ImapException("protocol-error", $"IMAP fetch message uid={uid} failed: {ex.Message}", ex);
      }

      var rawHeaders = string.Join("\r\n", msg.Headers.Select(h => $"{h.Field}: {h.Value}"));
      List<ImapAttachment> attachments = [];
      foreach (var entity in msg.BodyParts.OfType<MimePart>())
      {
        var isAtt = entity.IsAttachment || !string.IsNullOrEmpty(entity.FileName) || !string.IsNullOrEmpty(entity.ContentId);
        var isTextBody = !entity.IsAttachment && string.IsNullOrEmpty(entity.FileName) && entity.ContentType.MimeType.ToLowerInvariant() is "text/plain" or "text/html";
        if (!isAtt || isTextBody) continue;
        using var ms = new MemoryStream();
        if (entity.Content != null) await entity.Content.DecodeToAsync(ms);
        var bytes = ms.ToArray();
        var inline = entity.ContentDisposition?.Disposition.Equals("inline", StringComparison.OrdinalIgnoreCase) == true
          || (entity.ContentDisposition is null && !string.IsNullOrEmpty(entity.ContentId));
        attachments.Add(new ImapAttachment(
          ContentType: entity.ContentType.MimeType.ToLowerInvariant(),
          Content: bytes,
          Size: bytes.Length,
          Inline: inline,
          ContentId: !string.IsNullOrEmpty(entity.ContentId) ? StripAngleBrackets(entity.ContentId) : null,
          Filename: entity.FileName));
      }

      var cc = ConvertAddresses(msg.Cc);
      return new FullMessage(
        Uid: uid,
        From: ConvertAddresses(msg.From),
        To: ConvertAddresses(msg.To),
        Subject: NormalizeSubject(msg.Subject),
        Date: msg.Date != DateTimeOffset.MinValue ? msg.Date : DateTimeOffset.UnixEpoch,
        Attachments: attachments,
        Headers: ParseHeaders(rawHeaders),
        Cc: cc.Count > 0 ? cc : null,
        Text: msg.TextBody,
        Html: msg.HtmlBody);
    }

    public async Task MarkReadAsync(uint uid)
    {
      var folder = EnsureFolder();
      try { await folder.AddFlagsAsync(new UniqueId(uid), MessageFlags.Seen, silent: true); }
      catch (Exception ex) { throw new ImapException("protocol-error", $"IMAP mark read uid={uid} failed: {ex.Message}", ex); }
    }

    public async Task MarkUnreadAsync(uint uid)
    {
      var folder = EnsureFolder();
      try { await folder.RemoveFlagsAsync(new UniqueId(uid), MessageFlags.Seen, silent: true); }
      catch (Exception ex) { throw new ImapException("protocol-error", $"IMAP mark unread uid={uid} failed: {ex.Message}", ex); }
    }

    public async Task MoveMessageAsync(uint uid, string toFolder)
    {
      var folder = EnsureFolder();
      try
      {
        var dest = await client.GetFolderAsync(toFolder);
        await folder.MoveToAsync(new UniqueId(uid), dest);
      }
      catch (FolderNotFoundException ex) { throw new ImapException("folder-not-found", $"Folder not found: {toFolder}", ex); }
      catch (Exception ex) { throw new ImapException("protocol-error", $"IMAP move uid={uid} → {toFolder} failed: {ex.Message}", ex); }
    }

    public async Task DeleteMessageAsync(uint uid)
    {
      var folder = EnsureFolder();
      try
      {
        await folder.AddFlagsAsync(new UniqueId(uid), MessageFlags.Deleted, silent: true);
        await folder.ExpungeAsync([new UniqueId(uid)]);
      }
      catch (Exception ex) { throw new ImapException("protocol-error", $"IMAP delete uid={uid} failed: {ex.Message}", ex); }
    }

    public async Task DisconnectAsync()
    {
      if (!connected) return;
      connected = false;
      currentFolder = null;
      try { if (client.IsConnected) await client.DisconnectAsync(quit: true); }
      catch { /* best-effort logout */ }
      finally { client.Dispose(); }
    }

    public ValueTask DisposeAsync() => new(DisconnectAsync());

    private static IReadOnlyList<ImapAddress> ConvertAddresses(InternetAddressList? list)
    {
      if (list is null) return [];
      List<ImapAddress> outList = [];
      foreach (var mb in list.Mailboxes)
        if (!string.IsNullOrEmpty(mb.Address))
          outList.Add(new ImapAddress(mb.Address, string.IsNullOrEmpty(mb.Name) ? null : mb.Name));
      return outList;
    }

    private static IReadOnlyList<string> ConvertFlags(MessageFlags? flags)
    {
      if (!flags.HasValue) return [];
      var f = flags.Value;
      List<string> list = [];
      if (f.HasFlag(MessageFlags.Seen)) list.Add("\\Seen");
      if (f.HasFlag(MessageFlags.Answered)) list.Add("\\Answered");
      if (f.HasFlag(MessageFlags.Flagged)) list.Add("\\Flagged");
      if (f.HasFlag(MessageFlags.Deleted)) list.Add("\\Deleted");
      if (f.HasFlag(MessageFlags.Draft)) list.Add("\\Draft");
      return list;
    }
  }
}
