defmodule Molecule.AESTest do
  use ExUnit.Case
  alias Molecule.Encryption
  alias Molecule.Encryption.{AES, WebCrypto, StreamError}
  @key String.duplicate("ab", 32)
  @new String.duplicate("cd", 32)
  @opts [key: @key, prior_keys: [%{version: 7, key: String.duplicate("ef", 32)}]]
  @text "café 🌿"
  @context "tenant"
  defp run(stream, data) do
    data
    |> :binary.bin_to_list()
    |> Enum.chunk_every(37)
    |> Enum.map(&:binary.list_to_bin/1)
    |> stream.()
    |> Enum.to_list()
    |> IO.iodata_to_binary()
  end

  defp flip(data, n) do
    <<head::binary-size(n), x, tail::binary>> = data
    <<head::binary, Bitwise.bxor(x, 1), tail::binary>>
  end

  for {kind, mod} <- [{"aes", AES}, {"webcrypto", WebCrypto}] do
    @mod mod
    @kind kind
    test "published #{@kind} exchanges authenticated ciphertext, hashes and rotated keys" do
      pid = start_supervised!({@mod, @opts})
      on_exit(fn -> Molecule.Bond.unbond("encryption") end)
      Encryption.set_provider(@mod, pid)
      cipher = Encryption.encrypt(@text, @context)
      assert Encryption.decrypt(cipher, @context) == @text
      assert Encryption.stream_encryption?({@mod, pid}) == (@mod == AES)
      assert :ok = Encryption.rotate_key(@key, @new)
      rotated = Encryption.encrypt(@text)
      assert String.starts_with?(rotated, "v8:")
      streams = if @mod == AES, do: streams(pid), else: []
      input = Jason.encode!(%{cipher: cipher, rotated: rotated, streams: streams})

      {raw, 0} =
        System.cmd("node", [Path.expand("../../../reference/aes.mjs", __DIR__), @kind, input])

      n = Jason.decode!(raw)
      assert Encryption.decrypt(n["cipher"], @context) == @text
      assert Encryption.decrypt(n["rotated"]) == @text
      assert Encryption.decrypt(n["prior"]) == "old"
      assert Encryption.hash(@text) == n["hash"]

      assert Enum.map(
               [n["hash"], String.upcase(n["hash"]), "invalid"],
               &Encryption.verify(@text, &1)
             ) == n["verified"]

      configs = [
        [key: "bad"],
        [key_version: -1],
        [key_version: 65536],
        [prior_keys: [%{version: 1, key: @key}]]
      ]

      for {opts, [_, message]} <- Enum.zip(configs, n["config"]) do
        assert_raise ArgumentError, message, fn -> @mod.start_link(Keyword.merge(@opts, opts)) end
      end

      ops = [
        fn -> Encryption.decrypt("bad") end,
        fn -> Encryption.decrypt(cipher, "wrong") end,
        fn -> Encryption.decrypt(String.replace_prefix(cipher, "v1:", "v3:")) end,
        fn -> Encryption.rotate_key(@key, @new) end
      ]

      for {op, [_, message]} <- Enum.zip(ops, n["errors"]),
          do: assert_raise(ArgumentError, message, op)

      if @mod == AES, do: check_streams(pid, streams, n)
    end
  end

  defp streams(pid) do
    seal = AES.encrypt_stream(pid, context: @context, chunk_bytes: 4096)
    for n <- [0, 1, 4095, 4096, 8201], do: [n, Base.encode64(run(seal, :binary.copy("A", n)))]
  end

  defp check_streams(pid, streams, n) do
    old = System.get_env("ENCRYPTION_KEY")

    try do
      System.delete_env("ENCRYPTION_KEY")
      assert_raise ArgumentError, List.last(n["envError"]), fn -> AES.start_link([]) end
      System.put_env("ENCRYPTION_KEY", @key)
      provider = start_supervised!(Supervisor.child_spec({AES, []}, id: :env_aes))
      assert AES.decrypt(provider, n["envCipher"], nil) == @text
    after
      if old, do: System.put_env("ENCRYPTION_KEY", old), else: System.delete_env("ENCRYPTION_KEY")
    end

    open = AES.decrypt_stream(pid, context: @context)
    assert length(n["stream"]) == length(streams)

    for {[size, _], encoded} <- Enum.zip(streams, n["stream"]) do
      assert run(open, Base.decode64!(encoded)) == :binary.copy("A", size)
    end

    b = Base.decode64!(List.last(n["stream"]))

    cases = [
      binary_part(b, 0, 10),
      flip(b, 0),
      flip(b, 9),
      flip(b, 46),
      flip(b, 54),
      binary_part(b, 0, 54 + 4112),
      flip(b, byte_size(b) - 1)
    ]

    for {data, [code, message]} <- Enum.zip(cases, n["streamErrors"]) do
      e = assert_raise StreamError, message, fn -> run(open, data) end
      assert e.code == code
    end

    assert [AES.prune_key_versions(pid, [1]), AES.prune_key_versions(pid)] == n["pruned"]
    assert_raise ArgumentError, fn -> Encryption.decrypt(n["cipher"], @context) end
  end
end
