defmodule Molecule.ProvidersTest do
  use ExUnit.Case
  alias Molecule.{Provider, Bond}

  defmodule Recorder do
    # Implement each distinct callback once, including callbacks shared between behaviours.
    contracts = Molecule.Provider.contracts()

    callbacks =
      for {_, c} <- contracts,
          m <- c["methods"],
          uniq: true,
          do: {m["operation"], length(m["params"])}

    for {op, n} <- callbacks do
      args = Macro.generate_arguments(n, __MODULE__)

      def unquote(Molecule.Provider.function(op))(id, unquote_splicing(args)) do
        if id == :fail, do: raise("upstream failure")
        result = %{"operation" => unquote(op), "args" => [unquote_splicing(args)], "id" => id}
        Process.put(:observed, result)
        result
      end
    end
  end

  setup_all do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/providers.mjs", __DIR__)])
    %{published: Jason.decode!(json)}
  end

  for {type, contract} <- Provider.contracts() do
    @type_name type
    @api Provider.module(type)
    @not_required !!contract["notRequired"]
    @optional !!contract["optional"]
    @methods contract["methods"]
    test "published #{@type_name} core dispatch, replacement, optional arguments and failures", %{
      published: published
    } do
      type = @type_name
      ref = Map.fetch!(published, type)

      on_exit(fn ->
        Bond.unexpect(type)
        Bond.unbond_all(type)
      end)

      refute @api.has_provider?()

      if @optional do
        assert is_nil(apply(@api, :get_optional_provider, []))
        assert :ok = Bond.validate!()
      else
        unless @not_required do
          apply(@api, :expect, [])
          assert_raise ArgumentError, ~r/Missing required bond providers/, &Bond.validate!/0
        end
      end

      assert_raise ArgumentError, ref["missing"], &@api.provider!/0
      @api.set_provider(__MODULE__)

      for {name, msg} <- ref["unsupported"] do
        method = Enum.find(@methods, &(&1["name"] == name))

        assert_raise ArgumentError, msg, fn ->
          apply(@api, Provider.function(name), List.duplicate(nil, method["required"]))
        end
      end

      assert length(@api.behaviour_info(:callbacks)) ==
               length(@methods) + Map.get(%{"cron" => 1, "encryption" => 2}, @type_name, 0)

      for id <- ["one", "two"] do
        :ok = @api.set_provider(Recorder, id)
        assert :ok = Bond.validate!()
        assert @api.has_provider?()
        assert @api.provider!() == {Recorder, id}
        if @optional, do: assert(apply(@api, :get_optional_provider, []) == {Recorder, id})
        rows = Enum.filter(ref["rows"], &(&1["id"] == id))
        assert MapSet.new(rows, & &1["name"]) == MapSet.new(@methods, & &1["name"])

        for row <- rows do
          Process.delete(:observed)
          assert apply(@api, Provider.function(row["name"]), row["args"]) == row["result"]
          assert Process.get(:observed) == row["observed"]
        end
      end

      @api.set_provider(Recorder, :fail)

      for m <- @methods do
        args = List.duplicate(nil, m["required"])

        assert_raise RuntimeError, "upstream failure", fn ->
          apply(@api, Provider.function(m["name"]), args)
        end
      end

      extra(type, @api, ref["extra"])
      assert Bond.unbond(type)
      refute @api.has_provider?()
    end
  end

  def close(:fail), do: raise("close failed")
  def close(pid), do: send(pid, :closed)

  defmodule OneDirection do
    def encrypt_stream(_, stream), do: stream
  end

  defmodule BothDirections do
    def encrypt_stream(_, stream), do: stream
    def decrypt_stream(_, stream), do: stream
  end

  defp extra("encryption", api, ref) do
    assert api.stream_format() == ref["format"]

    for [code, valid, plain] <- ref["codes"] do
      cause = RuntimeError.exception("cause")
      e = Molecule.Encryption.StreamError.exception(code: code, message: "fixture", cause: cause)
      assert e.name == ref["name"]
      assert e.message == "fixture" and e.cause == cause
      assert api.stream_error?(e) == valid
      assert api.stream_error?(%{name: e.name, code: code}) == plain
    end

    assert Enum.map([Recorder, OneDirection, BothDirections], &api.stream_encryption?({&1, []})) ==
             ref["streams"]
  end

  defp extra("cron", api, ref) do
    api.set_provider(Recorder)
    assert :ok = api.close()
    api.set_provider(__MODULE__, self())
    assert :ok = api.close()
    assert_received :closed
    refute_received :closed
    assert ref["count"] == 1
    api.set_provider(__MODULE__, :fail)
    assert_raise RuntimeError, "close failed", &api.close/0
  end

  defp extra("content", api, ref) do
    for [v, expected] <- ref["values"], do: assert(api.content_validation_error?(v) == expected)
  end

  defp extra(_, _, _), do: :ok
end
