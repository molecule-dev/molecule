defmodule Molecule.Uploads.Encrypted do
  @moduledoc "Stream authenticated objects to any upload bond, retaining access to pre-encryption IDs."
  @behaviour MoleculeWeb.Upload
  alias Molecule.Encryption

  defmodule Error do
    defexception [:name, :message]
  end

  def name, do: "encrypted"

  def encode_encrypted_id(context, id),
    do: "enc1." <> Base.url_encode64(context, padding: false) <> "." <> id

  def parse_id("enc1." <> rest) do
    with [encoded, id] when encoded != "" and id != "" <- String.split(rest, ".", parts: 2),
         true <- Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, encoded),
         {:ok, context} <- Base.url_decode64(encoded, padding: false),
         true <- String.valid?(context) do
      %{context: context, innerId: id}
    else
      _ -> nil
    end
  end

  def parse_id(_), do: nil
  def encrypted_id?(id), do: not is_nil(parse_id(id))
  defp fail(name, msg), do: raise(Error, name: name, message: msg)

  defp encryption(opts) do
    provider = opts[:encryption] || Molecule.Bond.get("encryption")

    if is_nil(provider),
      do:
        fail(
          "EncryptionUnavailableError",
          "No encryption provider is bonded; bond one with stream encryption, e.g. @molecule/api-encryption-aes."
        )

    unless Encryption.stream_encryption?(provider),
      do:
        fail(
          "EncryptionUnavailableError",
          "The bonded encryption provider has no stream encryption; bond one that does, e.g. @molecule/api-encryption-aes."
        )

    provider
  end

  @impl true
  def store(opts, field, stream, info) do
    {cipher, pid} = encryption(opts)

    context =
      if opts[:context],
        do:
          opts[:context].(%{
            fieldname: field,
            filename: info[:filename] || "",
            mimeType: info.mime_type
          }),
        else: field

    unless is_binary(context) and context != "",
      do:
        fail(
          "InvalidEncryptionContextError",
          "The encryption context must be a non-empty string."
        )

    seal = cipher.encrypt_stream(pid, [context: context] ++ Keyword.take(opts, [:chunk_bytes]))
    {mod, config} = Keyword.fetch!(opts, :inner)

    with {:ok, file} <- mod.store(config, field, seal.(stream), info) do
      {:ok,
       Map.merge(file, %{
         id: encode_encrypted_id(context, file.id),
         filename: info[:filename] || "",
         encoding: info[:encoding],
         mimetype: info.mime_type
       })}
    end
  rescue
    e in [Error, Encryption.StreamError] ->
      Molecule.Analytics.track_bond_failure(%{
        bond: "uploads-encrypted",
        operation: "upload",
        error: e
      })

      {:error, e}
  end

  @impl true
  def get_file(opts, id), do: get_file(opts, id, %{})

  def get_file(opts, id, options) do
    {mod, config} = Keyword.fetch!(opts, :inner)

    unless Code.ensure_loaded?(mod) and function_exported?(mod, :get_file, 2),
      do: raise("The inner upload provider does not implement getFile.")

    case parse_id(id) do
      nil ->
        mod.get_file(config, id)

      %{context: context, innerId: key} ->
        if Map.has_key?(options, "expectContext") and options["expectContext"] != context,
          do:
            fail(
              "EncryptionContextMismatchError",
              "The file id carries a different encryption context than the one expected."
            )

        {cipher, pid} = encryption(opts)

        if source = mod.get_file(config, key),
          do: cipher.decrypt_stream(pid, context: context).(source)
    end
  end

  defp unwrap(file) do
    case parse_id(file.id) do
      nil -> file
      %{innerId: id} -> %{file | id: id}
    end
  end

  @impl true
  def delete(opts, file) do
    {mod, config} = Keyword.fetch!(opts, :inner)
    mod.delete(config, unwrap(file))
  end

  def delete_file(opts, id), do: delete(opts, %{id: id})

  def abort_upload(opts, file) do
    {mod, config} = Keyword.fetch!(opts, :inner)

    if function_exported?(mod, :abort_upload, 2),
      do: mod.abort_upload(config, unwrap(file)),
      else: delete(opts, file)
  end
end
