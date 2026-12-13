defmodule Molecule.JWT.Keys do
  @moduledoc "RSA signing keys in the shared PKCS#8 and SPKI PEM formats."
  def generate_key_pair do
    key = :public_key.generate_key({:rsa, 2048, 65537})
    public = {:RSAPublicKey, elem(key, 2), elem(key, 3)}
    %{privateKey: encode(:PrivateKeyInfo, key), publicKey: encode(:SubjectPublicKeyInfo, public)}
  end

  defp encode(tag, key),
    do:
      String.trim_trailing(:public_key.pem_encode([:public_key.pem_entry_encode(tag, key)])) <>
        "\n"

  defp paths(directory),
    do: {Path.join(directory, "jwt_private_key.pem"), Path.join(directory, "jwt_public_key.pem")}

  def write_keys(directory) do
    {private, public} = paths(directory)
    pair = generate_key_pair()

    unless File.exists?(directory) do
      File.mkdir_p!(directory)
      File.chmod!(directory, 0o700)
    end

    write_new(private, pair.privateKey)
    write_new(public, pair.publicKey)
  end

  defp write_new(path, data) do
    File.open!(path, [:write, :exclusive], fn file ->
      File.chmod!(path, 0o600)
      :ok = IO.binwrite(file, data)
    end)
  end

  defp normalize(s) do
    if String.contains?(s, "\n"), do: s, else: String.replace(s, "\\n", "\n")
  end

  def load(env \\ System.get_env()) do
    mode = env["NODE_ENV"] || "development"

    unless Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, mode),
      do: raise(ArgumentError, "Invalid environment name")

    directory = Path.expand(Path.join(env["JWT_KEYS_DIR"] || ".keys", mode))
    {private, public} = paths(directory)

    key =
      case env["JWT_PRIVATE_KEY"] do
        value when value in [nil, ""] ->
          unless File.regular?(private) and File.regular?(public) do
            if mode == "production",
              do:
                raise(
                  ArgumentError,
                  "JWT_PRIVATE_KEY is required in production (or mount persistent PEM files in #{directory}). Refusing to auto-generate ephemeral production keys."
                )

            write_keys(directory)
          end

          File.read!(private)

        value ->
          normalize(value)
      end

    checking =
      case env["JWT_PUBLIC_KEY"] do
        value when value in [nil, ""] ->
          if env["JWT_PRIVATE_KEY"] in [nil, ""] do
            File.read!(public)
          else
            signing = JOSE.JWK.from_pem(key)
            {_, {:RSAPublicKey, _, _} = rsa} = JOSE.JWK.to_key(JOSE.JWK.to_public(signing))
            encode(:SubjectPublicKeyInfo, rsa)
          end

        value ->
          normalize(value)
      end

    %{privateKey: key, publicKey: checking}
  end
end
