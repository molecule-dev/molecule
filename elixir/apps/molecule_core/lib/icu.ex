defmodule Molecule.I18n.ICU do
  @moduledoc false
  @on_load :load
  def load,
    do: :erlang.load_nif(:filename.join(:code.priv_dir(:molecule_core), ~c"molecule_icu"), 0)

  def run(_locale, _op, _args), do: :erlang.nif_error(:not_loaded)
end
