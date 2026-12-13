package dev.molecule;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import javax.sql.DataSource;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.*;
import org.springframework.core.env.Environment;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.security.crypto.password.*;

@Configuration(proxyBeanMethods = false)
@Import({
  ModuleRegistrar.class,
  ServletMiddleware.class,
  BillingRoutes.class,
  LifecycleRoutes.class,
  BondConfiguration.class,
  ProviderConfiguration.class,
  UserRoutes.class,
  TwoFactorRoutes.class,
  OAuthRoutes.class,
  CommentRoutes.class,
  ReactionRoutes.class,
  TaskRoutes.class,
  JournalRoutes.class,
  AddressRoutes.class,
  BookmarkRoutes.class,
  StreakRoutes.class,
  ReputationRoutes.class,
  PreferenceRoutes.class,
  FollowRoutes.class,
  RealtimeConfiguration.class
})
public class ResourceConfiguration {
  @Bean
  @ConditionalOnMissingBean(FeatureFlags.Provider.class)
  @org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
      name = "molecule.feature-flags",
      havingValue = "database")
  DatabaseFlags flags(DataSource source) {
    return new DatabaseFlags(source);
  }

  @Bean
  BondConfiguration.Registration flagRegistration(
      org.springframework.beans.factory.ObjectProvider<FeatureFlags.Provider> flags) {
    return registry -> flags.ifAvailable(value -> new FeatureFlags(registry).setProvider(value));
  }

  @Bean
  @ConditionalOnMissingBean
  DataSource database(Environment env) {
    String driver = env.getProperty("molecule.database", "sqlite");
    boolean mysql = driver.equals("mysql");
    var source = mysql ? new MySqlSource() : new DriverManagerDataSource();
    switch (driver) {
      case "sqlite" ->
          source.setUrl("jdbc:sqlite:" + env.getProperty("SQLITE_PATH", "molecule.db"));
      case "mysql", "postgresql" -> {
        var uri = URI.create(env.getRequiredProperty(mysql ? "MYSQL_URL" : "DATABASE_URL"));
        if (!(mysql
                ? "mysql".equals(uri.getScheme())
                : java.util.Set.of("postgresql", "postgres").contains(uri.getScheme()))
            || uri.getHost() == null)
          throw new IllegalArgumentException(
              mysql ? "Invalid MySQL connection" : "Invalid PostgreSQL connection");
        source.setUrl(
            "jdbc:"
                + driver
                + "://"
                + uri.getHost()
                + ":"
                + (uri.getPort() < 0 ? (mysql ? 3306 : 5432) : uri.getPort())
                + uri.getRawPath()
                + (uri.getRawQuery() == null ? "" : "?" + uri.getRawQuery()));
        if (uri.getRawUserInfo() != null) {
          var values = uri.getRawUserInfo().split(":", 2);
          source.setUsername(URLDecoder.decode(values[0], StandardCharsets.UTF_8));
          if (values.length > 1)
            source.setPassword(URLDecoder.decode(values[1], StandardCharsets.UTF_8));
        }
      }
      default -> throw new IllegalArgumentException("Unknown database bond");
    }
    return source;
  }

  @Bean(destroyMethod = "release")
  @org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
      name = "molecule.leadership",
      havingValue = "postgresql")
  @ConditionalOnMissingBean(InstanceLeadership.Leader.class)
  PostgresLeadership postgresLeadership(Environment env) {
    var configuration = new org.springframework.core.env.StandardEnvironment();
    configuration
        .getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "leadership",
                java.util.Map.of(
                    "molecule.database",
                    "postgresql",
                    "DATABASE_URL",
                    env.getRequiredProperty("DATABASE_URL"))));
    return new PostgresLeadership(database(configuration));
  }

  @Bean
  BondConfiguration.Registration leadershipRegistration(
      org.springframework.beans.factory.ObjectProvider<InstanceLeadership.Leader> leader) {
    return registry ->
        leader.ifAvailable(provider -> new InstanceLeadership(registry).setProvider(provider));
  }

  @Bean
  @ConditionalOnMissingBean
  ResourceStore resourceStore(DataSource source, Environment env) {
    var store = new JdbcResourceStore(source);
    if (java.util.Arrays.stream(env.getProperty("molecule.modules", "").split(","))
        .map(String::strip)
        .anyMatch("@molecule/api-leaderboard"::equals)) store.installLeaderboard();
    if (java.util.Arrays.stream(env.getProperty("molecule.modules", "").split(","))
        .map(String::strip)
        .anyMatch("@molecule/api-realtime-rooms"::equals)) store.installMembership();
    return store;
  }

  @Bean
  @ConditionalOnMissingBean
  PasswordEncoder passwordEncoder(Environment env) {
    return new PasswordBonds(
        env.getProperty("molecule.password", "bcrypt"), env.getProperty("SALT_ROUNDS"));
  }

  @Bean
  @ConditionalOnMissingBean
  SessionTokens sessionTokens(Environment env)
      throws java.io.IOException, java.security.GeneralSecurityException {
    return switch (env.getProperty("molecule.jwt", "jsonwebtoken")) {
      case "jsonwebtoken" -> RsaSessionTokens.load(env);
      case "webcrypto" ->
          new WebCryptoJwt(
              env.getRequiredProperty("JWT_SECRET"),
              env.getProperty("JWT_EXPIRES_TIME", Long.class, 604800L),
              java.time.Clock.systemUTC());
      default -> throw new IllegalArgumentException("Unknown JWT bond");
    };
  }

  @Bean
  BondConfiguration.Registration resources(
      ResourceStore store, PasswordEncoder passwords, SessionTokens tokens) {
    return registry -> {
      registry.bond("database", store);
      if (store instanceof Database.Store datastore) registry.bond("datastore", datastore);
      registry.bond("jwt", tokens);
      registry.bond("password", passwords);
    };
  }
}
