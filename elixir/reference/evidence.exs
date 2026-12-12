defmodule Molecule.EvidenceFormatter do
  use GenServer

  @impl true
  def init(_), do: {:ok, []}

  @impl true
  def handle_cast({:test_finished, %{state: nil, name: name, tags: %{file: file}}}, cases) do
    path = Path.relative_to(file, Path.expand("../..", __DIR__))

    {:noreply,
     [%{path: path, case: String.replace_prefix(Atom.to_string(name), "test ", "")} | cases]}
  end

  def handle_cast({:suite_finished, _}, cases) do
    path = System.fetch_env!("MOLECULE_EXUNIT_RESULTS")
    File.write!(path, :json.encode(cases), [:append])
    File.write!(path, "\n", [:append])
    {:noreply, cases}
  end

  def handle_cast(_, cases), do: {:noreply, cases}
end
