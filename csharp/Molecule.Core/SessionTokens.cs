namespace Molecule.Core;

public sealed record SessionClaims(Guid Id, Guid UserId, Guid DeviceId);
public interface ISessionTokens
{
  string Sign(SessionClaims claims, DateTimeOffset issued, DateTimeOffset expires);
  Task<SessionClaims?> VerifyAsync(string token);
}
