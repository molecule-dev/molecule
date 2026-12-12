if System.get_env("MOLECULE_EXUNIT_RESULTS") do
  Code.require_file("../../../reference/evidence.exs", __DIR__)
  ExUnit.start(formatters: [ExUnit.CLIFormatter, Molecule.EvidenceFormatter])
else
  ExUnit.start()
end
