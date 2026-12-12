using Molecule.Core.Delegates;
using System.Text.Json;
namespace Molecule.Core;

public interface IInboundEmail
{
  Task<JsonElement> ParseWebhookPayload(JsonElement headers, object body);
  Task<bool> VerifySignature(JsonElement headers, ReadOnlyMemory<byte> body);
}
public interface IReplyEmail : IInboundEmail
{
  bool SupportsReply();
  Task<JsonElement> ReplyTo(JsonElement email, JsonElement reply);
}
public sealed class InboundEmails(Bonds bonds) : ProviderFacade<IInboundEmail>(bonds, "emails-inbound", "Inbound-emails provider not configured. Bond one first using bond('emails-inbound', provider).")
{
  public Task<JsonElement> ParseWebhookPayload(JsonElement headers, object body) => GetProvider().ParseWebhookPayload(headers, body);
  public Task<bool> VerifySignature(JsonElement headers, ReadOnlyMemory<byte> body) => GetProvider().VerifySignature(headers, body);
  public Task<bool> VerifySignature(JsonElement headers, string body) => VerifySignature(headers, System.Text.Encoding.UTF8.GetBytes(body));
  public bool SupportsReply() => GetProvider() is IReplyEmail provider && provider.SupportsReply();
  public Task<JsonElement> ReplyTo(JsonElement email, JsonElement reply)
  {
    if (GetProvider() is not IReplyEmail provider || !provider.SupportsReply()) throw new InvalidOperationException("Bonded inbound-emails provider does not support reply dispatch. Use the outbound @molecule/api-emails bond instead.");
    return provider.ReplyTo(email, reply);
  }
}
