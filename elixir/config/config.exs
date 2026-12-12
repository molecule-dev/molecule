import Config

config :molecule_web, MoleculeWeb.Endpoint,
  adapter: Bandit.PhoenixAdapter,
  pubsub_server: MoleculeWeb.PubSub,
  render_errors: [formats: [json: MoleculeWeb.ErrorJSON], layout: false]

config :phoenix, :filter_parameters, [
  "password",
  "Password",
  "token",
  "Token",
  "secret",
  "code",
  "state",
  "verifier"
]
