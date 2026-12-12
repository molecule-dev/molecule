defmodule Molecule.Encryption.Chunked do
  @moduledoc "Lazy MOLAEAD2 transforms. Every record is authenticated before release."
  alias Molecule.Encryption.{Keyring, StreamError}
  @info "mol-aead-chunked-v2"
  @sizes 4096..16_777_216
  defp fail(code, msg), do: raise(StreamError, code: code, message: msg)
  defp mac(k, data), do: :crypto.mac(:hmac, :sha256, k, data)
  defp id(key), do: binary_part(mac(key, @info <> "/kid"), 0, 8)

  defp material(key, salt, header, context, size, mode) do
    prk = mac(salt, key)
    derived = mac(prk, [@info, <<1>>])
    prefix = binary_part(mac(prk, [derived, @info, <<2>>]), 0, 8)

    %{
      key: derived,
      prefix: prefix,
      aad: [header, context || ""],
      size: size,
      mode: mode,
      counter: 0
    }
  end

  def encrypt(pid, opts) do
    {v, key, default} = Keyring.current(pid)
    size = opts[:chunk_bytes] || default || 1_048_576

    unless size in @sizes,
      do:
        fail(
          "internal",
          "Stream chunk size must be a whole number of bytes between 4096 and 16777216; got #{size}."
        )

    fn chunks ->
      Stream.transform(
        Stream.concat([:start], chunks),
        fn -> nil end,
        fn
          :start, nil ->
            salt = :crypto.strong_rand_bytes(32)
            header = <<"MOLAEAD2", v::16, size::32, salt::binary, id(key)::binary>>
            {[header], {material(key, salt, header, opts[:context], size, :seal), ""}}

          part, {s, buffer} ->
            consume(s, buffer <> part, [])
        end,
        &finish/1,
        fn _ -> :ok end
      )
    end
  end

  def decrypt(pid, opts) do
    fn chunks ->
      Stream.transform(
        chunks,
        fn -> {nil, ""} end,
        fn
          part, {nil, buffer} -> parse(buffer <> part, pid, opts[:context])
          part, {s, buffer} -> consume(s, buffer <> part, [])
        end,
        &finish/1,
        fn _ -> :ok end
      )
    end
  end

  defp parse(data, _, _) when byte_size(data) < 54, do: {[], {nil, data}}

  defp parse(<<header::binary-size(54), rest::binary>>, pid, context) do
    <<magic::binary-size(8), v::16, size::32, salt::binary-size(32), kid::binary>> = header

    unless magic == "MOLAEAD2",
      do:
        fail(
          "bad-header",
          "This is not an encrypted stream (its header does not start with MOLAEAD2)."
        )

    unless size in @sizes,
      do:
        fail(
          "bad-header",
          "The encrypted stream's header names an invalid chunk size (#{size} bytes)."
        )

    key = Keyring.key(pid, v) || fail("unknown-key-version", Keyring.missing(v))

    unless :crypto.hash_equals(kid, id(key)),
      do:
        fail(
          "unknown-key",
          "The encrypted stream was written under a different key for key version #{v} than the one configured (key id mismatch). Check the encryption key configuration."
        )

    consume(material(key, salt, header, context, size + 16, :open), rest, [])
  end

  defp consume(%{size: n} = s, data, acc) when byte_size(data) >= n do
    <<record::binary-size(n), rest::binary>> = data
    output = crypt(s, record, 0)
    consume(%{s | counter: s.counter + 1}, rest, [output | acc])
  end

  defp consume(s, rest, acc), do: {Enum.reverse(acc), {s, rest}}

  defp finish({nil, b}),
    do:
      fail(
        "bad-header",
        "The encrypted stream ended before its 54-byte header was complete (#{byte_size(b)} byte(s))."
      )

  defp finish({%{mode: :open, counter: n}, b}) when byte_size(b) < 16,
    do:
      fail(
        "truncated",
        "The encrypted stream was truncated: it ended after #{n} chunk(s) without its final chunk."
      )

  defp finish({s, b}), do: {[crypt(s, b, 1)], nil}

  defp crypt(%{counter: n} = s, data, final) do
    if n > 0xFFFFFFFF,
      do:
        fail(
          "overflow",
          if(s.mode == :open,
            do: "The encrypted stream has more than 2^32 chunks.",
            else:
              "The stream is too long to encrypt: it would need more than 2^32 chunks. Use a larger chunk size."
          )
        )

    nonce = <<s.prefix::binary, n::32>>
    aad = [s.aad, <<n::32, final>>]

    case s.mode do
      :seal ->
        {cipher, tag} =
          :crypto.crypto_one_time_aead(:aes_256_gcm, s.key, nonce, data, aad, 16, true)

        cipher <> tag

      :open ->
        size = byte_size(data) - 16
        <<cipher::binary-size(size), tag::binary>> = data

        case :crypto.crypto_one_time_aead(:aes_256_gcm, s.key, nonce, cipher, aad, tag, false) do
          :error ->
            fail(
              "auth",
              "Chunk #{n} of the encrypted stream failed authentication: the data or header was altered, chunks were reordered or cut, or the context does not match."
            )

          plain ->
            plain
        end
    end
  end
end
