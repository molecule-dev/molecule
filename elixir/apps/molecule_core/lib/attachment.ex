defmodule Molecule.Email.Attachment do
  @moduledoc false
  def bytes(a) do
    case String.downcase(a[:encoding] || "") do
      x when x in ["base64", "base64url"] ->
        s =
          a.content
          |> String.replace("-", "+")
          |> String.replace("_", "/")
          |> String.replace(~r/[^a-zA-Z0-9+\/]/, "")

        Base.decode64!(s, padding: false)

      "hex" ->
        Base.decode16!(a.content, case: :mixed)

      x when x in ["latin1", "ascii", "binary"] ->
        for <<c::utf8 <- a.content>>, into: <<>>, do: <<c>>

      x when x in ["utf16le", "utf-16le", "ucs-2", "ucs2"] ->
        :unicode.characters_to_binary(a.content, :utf8, {:utf16, :little})

      _ ->
        a.content
    end
  end
end
