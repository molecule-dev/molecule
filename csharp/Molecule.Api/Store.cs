using Microsoft.EntityFrameworkCore;

namespace Molecule.Api;

public sealed class Account
{
  public Guid Id { get; set; } = Guid.NewGuid();
  public string? Username { get; set; }
  public string? Email { get; set; }
  public string? Name { get; set; }
  public string PasswordHash { get; set; } = "";
  public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
  public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
  public object Profile() => new { Id, Username, Email, Name, CreatedAt, UpdatedAt };
}

public sealed class Session
{
  public Guid Id { get; set; } = Guid.NewGuid();
  public required Account User { get; set; }
  public required string Digest { get; set; }
  public DateTime Expires { get; set; }
}

public sealed class Store(DbContextOptions<Store> options) : DbContext(options)
{
  public DbSet<Account> Accounts => Set<Account>();
  public DbSet<Session> Sessions => Set<Session>();
  public DbSet<Comment> Comments => Set<Comment>();
  protected override void OnModelCreating(ModelBuilder builder)
  {
    builder.Entity<Account>().HasIndex(a => a.Email).IsUnique();
    builder.Entity<Account>().HasIndex(a => a.Username).IsUnique();
    builder.Entity<Account>().Property(a => a.PasswordHash).IsConcurrencyToken();
    builder.Entity<Session>().HasIndex(s => s.Digest).IsUnique();
  }
}

public static class DatabaseBonds
{
  public static IServiceCollection AddDatabase(this IServiceCollection services, IConfiguration config)
  {
    var connection = config.GetConnectionString("Database");
    return config["DatabaseProvider"] switch
    {
      "postgresql" => services.AddDbContext<Store>(o => o.UseNpgsql(connection ?? throw new InvalidOperationException("Set ConnectionStrings__Database."))),
      "sqlite" or null => services.AddDbContext<Store>(o => o.UseSqlite(connection ?? "Data Source=molecule.db")),
      _ => throw new InvalidOperationException("Unknown database provider.")
    };
  }
}
