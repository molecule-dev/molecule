import Config

if System.get_env("PHX_SERVER") do
  config :molecule_web, MoleculeWeb.Endpoint,
    server: true,
    http: [ip: {127, 0, 0, 1}, port: String.to_integer(System.get_env("PORT", "4000"))],
    secret_key_base: System.fetch_env!("SECRET_KEY_BASE")
end
