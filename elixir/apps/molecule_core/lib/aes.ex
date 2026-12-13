defmodule Molecule.Encryption.Keyring do
  @moduledoc false
  use Agent

  def start_link(opts, kind) do
    if kind == :web and Keyword.get(opts, :algorithm, "aes-256-gcm") != "aes-256-gcm",
      do: raise(ArgumentError, "The Web Crypto encryption bond supports AES-256-GCM.")

    v = Keyword.get(opts, :key_version, 1)
    validate(v, kind, :current)
    key = decode(Keyword.fetch!(opts, :key), kind, "key")

    keys =
      Enum.reduce(opts[:prior_keys] || [], [], fn %{version: old, key: hex}, acc ->
        validate(old, kind, :prior)

        if kind == :web and (v == old or List.keymember?(acc, old, 0)),
          do: raise(ArgumentError, "Duplicate AES key version.")

        if v == old,
          do:
            raise(
              ArgumentError,
              "priorKeys[v#{old}] names the current keyVersion; prior versions must differ."
            )

        List.keystore(acc, old, 0, {old, decode(hex, kind, "priorKeys[v#{old}]")})
      end)

    state = %{keys: keys ++ [{v, key}], version: v, kind: kind, chunk: opts[:stream_chunk_bytes]}
    Agent.start_link(fn -> state end, Keyword.take(opts, [:name]))
  end

  defp validate(v, _, _) when v in 0..65535, do: :ok

  defp validate(_, :web, _),
    do: raise(ArgumentError, "AES key version must be an integer from 0 to 65535.")

  defp validate(_, :aes, :rotate),
    do:
      raise(
        ArgumentError,
        "rotateKey: no key version left below 65536; prune old versions first."
      )

  defp validate(v, _, :current),
    do: raise(ArgumentError, "keyVersion must be an integer from 0 to 65535 (got #{v}).")

  defp validate(v, _, :prior),
    do: raise(ArgumentError, "priorKeys versions must be integers from 0 to 65535 (got #{v}).")

  defp decode(s, kind, label) do
    case Base.decode16(s, case: :mixed) do
      {:ok, <<_::256>> = key} ->
        key

      _ when kind == :web ->
        raise ArgumentError, "AES-256-GCM requires a 64-digit hexadecimal key."

      _ ->
        raise ArgumentError,
              "Invalid AES #{label}: expected exactly 64 hex characters (a 256-bit key); got #{String.length(s)} character(s). Generate one with `openssl rand -hex 32`."
    end
  end

  def current(pid),
    do:
      Agent.get(pid, fn %{version: v, keys: keys, chunk: chunk} ->
        {v, elem(List.keyfind(keys, v, 0), 1), chunk}
      end)

  def key(pid, v),
    do:
      Agent.get(pid, fn state ->
        case List.keyfind(state.keys, v, 0) do
          nil -> nil
          {_, key} -> key
        end
      end)

  def prune(pid, keep) do
    Agent.get_and_update(pid, fn state ->
      {retained, removed} =
        Enum.split_with(state.keys, fn {v, _} -> v == state.version or v in keep end)

      {Enum.map(removed, &elem(&1, 0)), %{state | keys: retained}}
    end)
  end

  def rotate(pid, old, new) do
    result =
      Agent.get_and_update(pid, fn %{kind: kind, keys: keys} = s ->
        try do
          fresh = if kind == :aes, do: decode(new, kind, "newKey")
          expected = elem(List.keyfind(keys, s.version, 0), 1)

          if kind == :web do
            unless :crypto.hash_equals(expected, decode(old, kind, "key")),
              do: raise(ArgumentError, "Old key does not match the current key.")
          else
            unless is_binary(old) and Regex.match?(~r/\A[0-9a-fA-F]{64}\z/, old) and
                     :crypto.hash_equals(expected, Base.decode16!(old, case: :mixed)),
                   do: raise(ArgumentError, "Old key does not match the current encryption key")
          end

          v = Enum.max(Enum.map(keys, &elem(&1, 0))) + 1
          validate(v, kind, :rotate)
          next = fresh || decode(new, kind, "key")
          {:ok, %{s | version: v, keys: keys ++ [{v, next}]}}
        rescue
          e in ArgumentError -> {e, s}
        end
      end)

    if result != :ok, do: raise(result)
    :ok
  end

  def hex(bytes), do: Base.encode16(bytes, case: :lower)

  def missing(v),
    do:
      "No encryption key available for key version #{v}; seed it via priorKeys or do not prune it before re-encrypting its ciphertext"

  def seal(pid, text, context) do
    {v, key, _} = current(pid)
    iv = :crypto.strong_rand_bytes(12)

    {body, tag} =
      :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, text, context || "", 16, true)

    "v#{v}:#{hex(iv)}:#{hex(tag)}:#{hex(body)}"
  end

  def open(pid, text, context, kind) do
    if kind == :web and
         !Regex.match?(~r/\Av\d{1,5}:[a-f0-9]{24}:[a-f0-9]{32}:(?:[a-f0-9]{2})*\z/, text),
       do: raise(ArgumentError, "Invalid AES ciphertext format.")

    {version, i, t, b} =
      case String.split(text, ":") do
        ["v" <> v, i, t, b] -> {v, i, t, b}
        [_, _, _, _] -> bad_version()
        _ -> raise ArgumentError, "Invalid ciphertext format"
      end

    unless Regex.match?(~r/\A\d+\z/, version), do: bad_version()
    v = String.to_integer(version)

    key =
      key(pid, v) ||
        raise(
          ArgumentError,
          if(kind == :web, do: "The ciphertext key version is unavailable.", else: missing(v))
        )

    iv = Base.decode16!(i, case: :mixed)
    tag = Base.decode16!(t, case: :mixed)
    body = Base.decode16!(b, case: :mixed)

    unless byte_size(tag) == 16 and byte_size(iv) > 0,
      do: raise(ArgumentError, "Invalid ciphertext format")

    case :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, body, context || "", tag, false) do
      :error ->
        raise ArgumentError,
              if(kind == :web,
                do: "The operation failed for an operation-specific reason",
                else: "Unsupported state or unable to authenticate data"
              )

      plain ->
        plain
    end
  end

  defp bad_version,
    do: raise(ArgumentError, "Invalid ciphertext format: missing or malformed key version prefix")
end

for {name, kind} <- [{Molecule.Encryption.AES, :aes}, {Molecule.Encryption.WebCrypto, :web}] do
  defmodule name do
    @behaviour Molecule.Encryption
    @kind kind
    alias Molecule.Encryption.Keyring
    def child_spec(opts), do: %{id: __MODULE__, start: {__MODULE__, :start_link, [opts]}}

    def start_link(opts) do
      config = if @kind == :aes, do: Keyword.put_new_lazy(opts, :key, &env_key!/0), else: opts
      Keyring.start_link(config, @kind)
    end

    defp env_key! do
      case System.get_env("ENCRYPTION_KEY") do
        value when value in [nil, ""] ->
          raise ArgumentError,
                "ENCRYPTION_KEY environment variable is required for AES encryption provider"

        value ->
          value
      end
    end

    @impl true
    def encrypt(pid, text, context), do: Keyring.seal(pid, text, context)
    @impl true
    def decrypt(pid, text, context), do: Keyring.open(pid, text, context, @kind)
    @impl true
    def hash(_, text), do: Keyring.hex(:crypto.hash(:sha256, text))
    @impl true
    def verify(pid, text, expected),
      do:
        is_binary(expected) and byte_size(expected) == 64 and
          :crypto.hash_equals(hash(pid, text), expected)

    @impl true
    def rotate_key(pid, old, new), do: Keyring.rotate(pid, old, new)

    if @kind == :aes do
      def prune_key_versions(pid, keep \\ []), do: Keyring.prune(pid, keep)
      @impl true
      def encrypt_stream(pid, opts), do: Molecule.Encryption.Chunked.encrypt(pid, opts)
      @impl true
      def decrypt_stream(pid, opts), do: Molecule.Encryption.Chunked.decrypt(pid, opts)
    end
  end
end
