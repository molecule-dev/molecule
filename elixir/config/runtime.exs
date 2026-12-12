import Config

if System.get_env("PHX_SERVER") do
  config :molecule_web, MoleculeWeb.Endpoint,
    server: true,
    http: [ip: {127, 0, 0, 1}, port: String.to_integer(System.get_env("PORT", "4000"))],
    secret_key_base: System.fetch_env!("SECRET_KEY_BASE")
end

database =
  case System.get_env("MOLECULE_DATABASE", "sqlite") do
    "sqlite" ->
      filename =
        if config_env() == :test,
          do: Path.join(System.tmp_dir!(), "molecule-#{System.pid()}.sqlite3"),
          else: "molecule.sqlite3"

      {Molecule.Database.SQLite,
       [database: filename, pool_size: 2, journal_mode: :delete, busy_timeout: 5000, log: false]}

    "mysql" ->
      {Molecule.Database.MySQL, [url: System.fetch_env!("MYSQL_URL"), log: false]}

    "postgresql" ->
      {Molecule.Database.PostgreSQL, [url: System.fetch_env!("DATABASE_URL"), log: false]}
  end

config :molecule_core, database: database

algorithm = System.get_env("JWT_ALGORITHM", "RS256")

private =
  if config_env() == :prod,
    do: System.fetch_env!("JWT_PRIVATE_KEY"),
    else: System.get_env("JWT_PRIVATE_KEY")

config :molecule_core,
  jwt: [algorithm, private, System.get_env("JWT_PUBLIC_KEY")],
  lifetime: String.to_integer(System.get_env("JWT_EXPIRES_TIME", "604800"))

config :molecule_web, secure_cookies: config_env() == :prod
