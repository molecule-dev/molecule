defmodule Molecule.Encryption do
  use Molecule.Provider, "encryption"
  @callback encrypt_stream(term(), keyword()) :: (Enumerable.t() -> Enumerable.t())
  @callback decrypt_stream(term(), keyword()) :: (Enumerable.t() -> Enumerable.t())
  @optional_callbacks encrypt_stream: 2, decrypt_stream: 2
  @codes ~w(bad-header unknown-key-version unknown-key auth truncated overflow internal)
  defmodule StreamError do
    defexception [:code, :message, :cause, name: "EncryptionStreamError"]
  end

  def stream_format, do: "mol-aead-chunked-v2"

  def stream_error?(%{__exception__: true, name: "EncryptionStreamError", code: code}),
    do: code in @codes

  def stream_error?(_), do: false

  def stream_encryption?({mod, _}),
    do:
      Code.ensure_loaded?(mod) and function_exported?(mod, :encrypt_stream, 2) and
        function_exported?(mod, :decrypt_stream, 2)
end
