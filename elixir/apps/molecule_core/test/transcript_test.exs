defmodule Molecule.AgentTranscriptTest do
  use ExUnit.Case
  alias Molecule.AgentTranscript

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/transcripts.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  setup do
    original = Molecule.Bond.get("agent-transcript")

    on_exit(fn ->
      if original,
        do: Molecule.Bond.bond("agent-transcript", original),
        else: Molecule.Bond.unbond("agent-transcript")
    end)
  end

  for module <- [
        AgentTranscript.MarkdownChat,
        AgentTranscript.MoleculeIDE,
        AgentTranscript.Cline,
        AgentTranscript.Cursor,
        AgentTranscript.CopilotChat,
        AgentTranscript.GeminiCLI,
        AgentTranscript.OpenCode,
        AgentTranscript.Pi,
        AgentTranscript.Codex,
        AgentTranscript.Aider,
        AgentTranscript.ClaudeCode,
        AgentTranscript.Autodetect
      ] do
    @reader module
    test "published #{module.format()} transcript detection, turns and rejected input", %{
      ref: all
    } do
      AgentTranscript.set_provider(@reader)
      ref = Map.fetch!(all, @reader.format())
      assert ref["label"] == @reader.label()
      assert ref["format"] == @reader.format()
      assert Enum.any?(ref["rows"], & &1["detect"])

      for row <- ref["rows"] do
        assert AgentTranscript.can_read_transcript(row["input"]) == row["detect"]

        if message = row["error"] do
          assert_raise ArgumentError, message, fn ->
            AgentTranscript.read_transcript(row["input"])
          end
        else
          assert AgentTranscript.read_transcript(row["input"])
                 |> Jason.encode!()
                 |> Jason.decode!() == row["session"]
        end
      end
    end
  end
end
