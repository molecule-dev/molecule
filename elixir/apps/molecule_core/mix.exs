defmodule MoleculeCore.MixProject do
  use Mix.Project

  def project do
    [
      app: :molecule_core,
      version: "0.1.0",
      build_path: "../../_build",
      config_path: "../../config/config.exs",
      deps_path: "../../deps",
      lockfile: "../../mix.lock",
      elixir: "~> 1.17",
      compilers: [:elixir_make] ++ Mix.compilers(),
      start_permanent: Mix.env() == :prod,
      deps: deps()
    ]
  end

  # Run "mix help compile.app" to learn about applications.
  def application do
    [
      extra_applications: [:logger],
      mod: {MoleculeCore.Application, []}
    ]
  end

  # Run "mix help deps" to learn about dependencies.
  defp deps do
    [
      {:elixir_make, "~> 0.10.1", runtime: false},
      {:saxy, "~> 1.6"},
      {:amqp, "~> 4.1"},
      {:decimal, "~> 3.2"},
      {:eqrcode, "~> 0.3.0"},
      {:mint, "~> 1.11"},
      {:finch, "~> 0.25.0"},
      {:req, "~> 0.7.5"},
      {:plug, "~> 1.20"},
      {:gen_smtp, "~> 1.2"},
      {:ecto_sql, "~> 3.15"},
      {:ecto_sqlite3, "~> 0.27.0"},
      {:postgrex, "~> 0.21"},
      {:myxql, "~> 0.8"},
      {:scrypt, "~> 2.1.3"},
      {:bcrypt_elixir, "~> 3.3"},
      {:jose, "~> 1.11"},
      {:jason, "~> 1.4"},
      {:castore, "~> 1.0"},
      {:redix, "~> 1.5"}
    ]
  end
end
