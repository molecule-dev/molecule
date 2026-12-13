using System.Globalization;
using System.Text.Json.Nodes;
using Molecule.Core;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Storage;
using Npgsql;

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
  public bool? TwoFactorEnabled { get; set; }
  public bool? EmailVerified { get; set; }
  public string? Avatar { get; set; }
  public string? Bio { get; set; }
  public string? OAuthData { get; set; }
  public OAuthIdentity? Identity { get; set; }
  public AccountPlan? Plan { get; set; }
  private static string Iso(DateTime value) =>
    (value.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(value, DateTimeKind.Utc) : value.ToUniversalTime())
      .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  public JsonObject Profile()
  {
    var fields = new JsonObject
    {
      ["id"] = Id.ToString(),
      ["username"] = Username,
      ["email"] = Email,
      ["name"] = Name,
      ["createdAt"] = Iso(CreatedAt),
      ["updatedAt"] = Iso(UpdatedAt)
    };
    if (TwoFactorEnabled.HasValue) fields["twoFactorEnabled"] = TwoFactorEnabled.Value;
    if (Identity != null) fields["oauthServer"] = Identity.Server;
    var verified = EmailVerified ?? (Identity != null ? Identity.EmailVerified : (bool?)null);
    if (verified.HasValue) fields["emailVerified"] = verified.Value;
    var bio = Bio ?? Identity?.Bio;
    if (bio != null) fields["bio"] = bio;
    if (Avatar != null) fields["avatar"] = Avatar;
    if (Plan != null)
    {
      fields["planKey"] = Plan.PlanKey;
      if (Plan.PlanAutoRenews.HasValue) fields["planAutoRenews"] = Plan.PlanAutoRenews.Value;
      if (Plan.PlanExpiresAt != null) fields["planExpiresAt"] = Plan.PlanExpiresAt;
    }
    return fields;
  }
}

public sealed class Session
{
  public Guid Id { get; set; } = Guid.NewGuid();
  public required Account User { get; set; }
  public required string Digest { get; set; }
  public DateTime Expires { get; set; }
}

public sealed partial class Store(DbContextOptions<Store> options) : DbContext(options)
{
  public DbSet<Account> Accounts => Set<Account>();
  public DbSet<Session> Sessions => Set<Session>();
  public DbSet<Comment> Comments => Set<Comment>();
  public DbSet<CommentNumber> CommentNumbers => Set<CommentNumber>();
  public DbSet<ResourceLink> ResourceLinks => Set<ResourceLink>();
  internal static bool IsUniqueViolation(Exception error) => error switch
  {
    PostgresException { SqlState: "23505" } => true,
    SqliteException { SqliteExtendedErrorCode: 2067 or 1555 } => true,
    DbUpdateException { InnerException: { } inner } => IsUniqueViolation(inner),
    _ => false
  };
  internal static bool IsTransientDbError(Exception error) => error switch
  {
    SqliteException { SqliteErrorCode: 5 or 6 } => true,
    PostgresException { SqlState: "40001" or "40P01" } => true,
    DbUpdateException { InnerException: { } inner } => IsTransientDbError(inner),
    _ => false
  };
  private async Task EnsureAccounts()
  {
    if (Database.IsSqlite())
    {
      if (!await Database.SqlQueryRaw<int>("SELECT 1 AS \"Value\" FROM pragma_table_info('Accounts') WHERE name='EmailVerified'").AnyAsync())
        await Database.ExecuteSqlRawAsync("ALTER TABLE \"Accounts\" ADD COLUMN \"EmailVerified\" INTEGER");
      if (!await Database.SqlQueryRaw<int>("SELECT 1 AS \"Value\" FROM pragma_table_info('Accounts') WHERE name='Avatar'").AnyAsync())
        await Database.ExecuteSqlRawAsync("ALTER TABLE \"Accounts\" ADD COLUMN \"Avatar\" TEXT");
      if (!await Database.SqlQueryRaw<int>("SELECT 1 AS \"Value\" FROM pragma_table_info('Accounts') WHERE name='Bio'").AnyAsync())
        await Database.ExecuteSqlRawAsync("ALTER TABLE \"Accounts\" ADD COLUMN \"Bio\" TEXT");
      if (!await Database.SqlQueryRaw<int>("SELECT 1 AS \"Value\" FROM pragma_table_info('Accounts') WHERE name='OAuthData'").AnyAsync())
        await Database.ExecuteSqlRawAsync("ALTER TABLE \"Accounts\" ADD COLUMN \"OAuthData\" TEXT");
    }
    else if (Database.IsNpgsql())
    {
      await Database.ExecuteSqlRawAsync("""
        ALTER TABLE "Accounts" ADD COLUMN IF NOT EXISTS "EmailVerified" boolean;
        ALTER TABLE "Accounts" ADD COLUMN IF NOT EXISTS "Avatar" text;
        ALTER TABLE "Accounts" ADD COLUMN IF NOT EXISTS "Bio" text;
        ALTER TABLE "Accounts" ADD COLUMN IF NOT EXISTS "OAuthData" text;
        """);
    }
  }
  public async Task InitializeAsync(bool comments)
  {
    if (Database.IsNpgsql())
    {
      // Npgsql EnsureCreated checks unrelated schemas, including those owned by extensions.
      var exists = await Database.SqlQueryRaw<bool>("""SELECT to_regclass('"Accounts"') IS NOT NULL AS "Value" """).SingleAsync();
      if (!exists)
      {
        await this.GetService<IRelationalDatabaseCreator>().CreateTablesAsync();
        return;
      }
    }
    else if (await Database.EnsureCreatedAsync()) return;
    await EnsureAccounts();
    await EnsureDevices();
    await EnsureChannels();
    await EnsureProjects();
    await EnsureTasks();
    await EnsurePlans();
    await EnsureLinks();
    await EnsureRecovery();
    await EnsureFactors();
    await EnsureIdentities();
    if (!comments) return;
    // Projects scaffolded before numbering already have a Comments table.
    if (Database.IsSqlite())
      await Database.ExecuteSqlRawAsync("""
        CREATE TABLE IF NOT EXISTS "CommentNumbers" ("Number" INTEGER PRIMARY KEY AUTOINCREMENT, "CommentId" TEXT NOT NULL UNIQUE REFERENCES "Comments"("Id") ON DELETE CASCADE);
        INSERT INTO "CommentNumbers" ("CommentId") SELECT "Id" FROM "Comments"
          WHERE NOT EXISTS (SELECT 1 FROM "CommentNumbers" WHERE "CommentId"="Comments"."Id")
          ORDER BY "CreatedAt","Id" ON CONFLICT ("CommentId") DO NOTHING;
        """);
    else if (Database.IsNpgsql())
      await Database.ExecuteSqlRawAsync("""
        CREATE TABLE IF NOT EXISTS "CommentNumbers" ("Number" integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, "CommentId" uuid NOT NULL UNIQUE REFERENCES "Comments"("Id") ON DELETE CASCADE);
        INSERT INTO "CommentNumbers" ("CommentId") SELECT "Id" FROM "Comments"
          WHERE NOT EXISTS (SELECT 1 FROM "CommentNumbers" WHERE "CommentId"="Comments"."Id")
          ORDER BY "CreatedAt","Id" ON CONFLICT ("CommentId") DO NOTHING;
        """);
  }
  protected override void OnModelCreating(ModelBuilder builder)
  {
    builder.Entity<TaskRecord>().HasOne<Account>().WithMany().HasForeignKey(row => row.UserId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<ProjectDocument>().HasOne<Account>().WithMany().HasForeignKey(row => row.UserId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<ProjectDocument>().HasIndex(row => row.Slug).IsUnique();
    builder.Entity<ChannelSettings>().HasOne<Account>().WithOne().HasForeignKey<ChannelSettings>(row => row.Id).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<AccountDevice>().HasOne<Account>().WithMany().HasForeignKey(device => device.UserId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<AccountDevice>().HasIndex(device => device.UserId);
    builder.Entity<AccountPlan>().HasKey(p => p.AccountId);
    builder.Entity<Account>().HasOne(a => a.Plan).WithOne().HasForeignKey<AccountPlan>(p => p.AccountId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<Account>().Navigation(a => a.Plan).AutoInclude();
    builder.Entity<PaymentClaim>().HasKey(p => new { p.Platform, p.TransactionId });
    builder.Entity<PaymentClaim>().HasOne<Account>().WithMany().HasForeignKey(p => p.UserId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<Account>().HasOne(a => a.Identity).WithOne().HasForeignKey<OAuthIdentity>(i => i.AccountId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<Account>().Navigation(a => a.Identity).AutoInclude();
    builder.Entity<OAuthIdentity>().HasIndex(i => new { i.Server, i.Subject }).IsUnique();
    builder.Entity<Recovery>().HasOne<Account>().WithOne().HasForeignKey<Recovery>(r => r.AccountId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<AccountFactor>().HasOne<Account>().WithOne().HasForeignKey<AccountFactor>(f => f.AccountId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<Recovery>().HasIndex(r => r.Digest).IsUnique();
    builder.Entity<Account>().HasIndex(a => a.Email).IsUnique();
    builder.Entity<Account>().HasIndex(a => a.Username).IsUnique();
    builder.Entity<Account>().Property(a => a.PasswordHash).IsConcurrencyToken();
    builder.Entity<Session>().HasIndex(s => s.Digest).IsUnique();
    builder.Entity<ResourceLink>().HasIndex(r => new { r.Kind, r.UserId, r.TargetType, r.TargetId, r.Subkey }).IsUnique();
    builder.Entity<Comment>().HasOne<Comment>().WithMany().HasForeignKey(c => c.ParentId).OnDelete(DeleteBehavior.Cascade);
    builder.Entity<CommentNumber>().HasKey(n => n.Number);
    builder.Entity<CommentNumber>().HasIndex(n => n.CommentId).IsUnique();
    builder.Entity<CommentNumber>().HasOne<Comment>().WithOne().HasForeignKey<CommentNumber>(n => n.CommentId).OnDelete(DeleteBehavior.Cascade);
  }
}

public static class DatabaseBonds
{
  public static IServiceCollection AddD1Store(this IServiceCollection services, D1Binding binding)
  {
    services.AddBondFactory<ISqlPool>("database", sp => new D1Pool(binding));
    services.AddBondFactory<IDataStore>("datastore", sp => new SqlStore(sp.GetRequiredService<DatabaseApi>().GetPool(), SqlDialect.Sqlite));
    return services;
  }
  public static IServiceCollection AddSqlStore(this IServiceCollection services, SqlDialect dialect, string connection)
  {
    services.AddBondFactory<ISqlPool>("database", sp => new SqlPool(dialect, connection, sp.GetRequiredService<DatabaseApi>()));
    services.AddBondFactory<IDataStore>("datastore", sp => new SqlStore(sp.GetRequiredService<DatabaseApi>().GetPool(), dialect));
    return services;
  }

  public static IServiceCollection AddDatabase(this IServiceCollection services, IConfiguration config)
  {
    var connection = config.GetConnectionString("Database");
    return config["DatabaseProvider"] switch
    {
      "postgresql" => services.AddSqlStore(SqlDialect.PostgreSql, connection ?? throw new InvalidOperationException("Set ConnectionStrings__Database.")).AddDbContext<Store>(o => o.UseNpgsql(connection)),
      "sqlite" or null => services.AddSqlStore(SqlDialect.Sqlite, connection ?? "Data Source=molecule.db").AddDbContext<Store>(o => o.UseSqlite(connection ?? "Data Source=molecule.db")),
      _ => throw new InvalidOperationException("Unknown database provider.")
    };
  }
}
