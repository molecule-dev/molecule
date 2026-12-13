defmodule Molecule.Locales do
  @moduledoc "Locale dictionaries distributed by the Molecule API packages."

  @files Path.wildcard(Path.expand("../priv/locales/*.json", __DIR__))
  @catalogs Map.new(@files, fn file -> {Path.basename(file, ".json"), Path.basename(file)} end)

  def packages, do: Map.keys(@catalogs)

  @doc "Read a package by its suffix without accepting arbitrary filesystem paths."
  def catalog!(package) do
    filename = Map.fetch!(@catalogs, package)

    Application.app_dir(:molecule_core, ["priv", "locales", filename])
    |> File.read!()
    |> :json.decode()
  end

  def exports!(package) do
    Map.new(catalog!(package), fn {_, %{"export" => key, "messages" => messages}} ->
      {key, messages}
    end)
  end

  def messages!(package, language) do
    catalog!(package) |> Map.fetch!(language) |> Map.fetch!("messages")
  end
end
