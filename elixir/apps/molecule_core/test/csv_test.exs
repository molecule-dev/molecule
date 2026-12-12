defmodule Molecule.CSVTest do
  use ExUnit.Case
  alias Molecule.{Database, ImportExport, Bond}
  alias Molecule.ImportExport.CSV
  defp json(v), do: Jason.decode!(Jason.encode!(v))

  def create(owner, table, row) do
    send(owner, {:call, [table, row]})

    case row["value"] do
      "duplicate" -> raise "duplicate key"
      "bad" -> raise "invalid data"
      _ -> :ok
    end
  end

  def find_many(owner, table, q) do
    send(owner, {:call, [table, q]})
    Process.get(:rows)
  end

  setup do
    prev = Database.get_store()
    provider = Bond.get("import-export")

    on_exit(fn ->
      Database.set_store(prev)
      if provider, do: Bond.bond("import-export", provider), else: Bond.unbond("import-export")
    end)
  end

  test "published CSV and Excel escaping, bounded reads, job status, progress and query mapping" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/csv.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert length(ref["tests"]) == 5

    for r <- ref["tests"] do
      assert CSV.parse_csv(r["text"], r["delimiter"]) == r["data"]
      assert CSV.format_csv(r["data"], nil, r["delimiter"]) == r["csv"]
      assert CSV.format_excel(r["data"]) == r["excel"]
    end

    server = start_supervised!({CSV, [delimiter: ";", default_batch_size: 2, max_export_rows: 9]})
    ImportExport.set_provider(CSV, server)
    Database.set_store({__MODULE__, self()})
    Process.put(:rows, ref["json"])
    assert length(ref["imports"]) == 2

    for r <- ref["imports"] do
      opts = %{
        "mapping" => %{"v" => "value"},
        "skipDuplicates" => r["skipDuplicates"],
        "validateRow" => fn row -> row["value"] != "skip" end,
        "onProgress" => fn p -> send(self(), {:progress, json(p)}) end
      }

      result =
        case r["type"] do
          "CSV" -> ImportExport.import_csv("items", for(<<c <- r["data"]>>, do: <<c>>), opts)
          "JSON" -> ImportExport.import_json("items", r["data"], opts)
        end

      assert {:ok, _} = Ecto.UUID.cast(result.jobId)
      expected = Map.put(r["result"], "jobId", result.jobId)
      assert json(result) == expected

      assert json(ImportExport.get_job_status(result.jobId)) ==
               Map.merge(r["status"], %{"jobId" => result.jobId, "result" => expected})

      for p <- r["progress"], do: assert_received({:progress, ^p})
      for call <- r["calls"], do: assert_received({:call, ^call})
      refute_received {:progress, _}
      refute_received {:call, _}
    end

    assert json(ImportExport.get_job_status("missing")) == ref["missing"]
    assert ImportExport.export_csv("items", ref["query"]) == ref["csv"]
    assert ImportExport.export_excel("items", ref["query"]) == ref["excel"]
    assert ImportExport.export_json("items") == ref["json"]
    for call <- ref["calls"], do: assert_received({:call, ^call})
    [bytes, rows] = ref["errors"]
    limited = start_supervised!({CSV, [max_import_bytes: 2]}, id: :bytes)

    stream =
      Stream.map(["x", "\na", "unread"], fn chunk ->
        if chunk == "unread", do: flunk()
        chunk
      end)

    assert_raise ArgumentError, bytes, fn -> CSV.import_csv(limited, "items", stream, nil) end
    limited = start_supervised!({CSV, [max_import_rows: 1]}, id: :rows)
    assert_raise ArgumentError, rows, fn -> CSV.import_csv(limited, "items", "x\na\nb", nil) end
    refute_received {:call, _}
  end

  test "native CSV writes and reads through the Ecto store" do
    pid = start_supervised!({CSV, []})
    name = "csv_" <> String.replace(Ecto.UUID.generate(), "-", "")
    Database.query("CREATE TABLE #{name} (id VARCHAR(64) PRIMARY KEY,title VARCHAR(100))")
    on_exit(fn -> Database.query("DROP TABLE IF EXISTS #{name}") end)

    assert %{importedRows: 2} =
             CSV.import_csv(pid, name, ["title\n", <<195>>, <<169>>, "\nother"], nil)

    assert CSV.export_csv(pid, name, %{
             "columns" => ["title"],
             "filters" => [%{"field" => "title", "operator" => "eq", "value" => "é"}]
           }) == "title\né"
  end
end
