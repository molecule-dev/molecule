defmodule Molecule.Slug do
  @moduledoc "Fold Unicode text into URL slugs and resolve collisions through an injected lookup."
  @folds %{
    "ß" => "ss",
    "æ" => "ae",
    "œ" => "oe",
    "ø" => "o",
    "đ" => "d",
    "ð" => "d",
    "þ" => "th",
    "ł" => "l",
    "ı" => "i"
  }
  def slugify(text, opts \\ %{}) do
    separator = Map.get(opts, "separator", "-")
    limit = Map.get(opts, "maxLength", 80)

    slug =
      text
      |> String.normalize(:nfkd)
      |> String.replace(~r/\p{M}+/u, "")
      |> String.downcase()
      |> String.replace(~r/[ßæœøđðþłı]/u, &Map.fetch!(@folds, &1))
      |> String.split(~r/[^a-z0-9]+/, trim: true)
      |> Enum.join(separator)

    cut =
      if units(slug) > limit do
        prefix = truncate(slug, limit)

        case List.last(:binary.matches(prefix, separator)) do
          nil ->
            prefix

          {index, _} ->
            whole = binary_part(prefix, 0, index)
            if units(whole) >= limit / 2, do: whole, else: prefix
        end
      else
        slug
      end

    String.replace_suffix(cut, separator, "")
  end

  defp units(text), do: div(byte_size(:unicode.characters_to_binary(text, :utf8, :utf16)), 2)

  defp truncate(text, limit) do
    text
    |> String.codepoints()
    |> Enum.reduce_while({[], 0}, fn c, {acc, n} ->
      size = n + units(c)
      if size > limit, do: {:halt, {acc, n}}, else: {:cont, {[c | acc], size}}
    end)
    |> elem(0)
    |> Enum.reverse()
    |> IO.iodata_to_binary()
  end

  def unique(text, taken, opts \\ %{}) do
    separator = Map.get(opts, "separator", "-")

    base =
      case slugify(text, opts) do
        "" -> Map.get(opts, "fallback", "item")
        value -> value
      end

    candidates =
      if opts["alwaysSuffix"] do
        Stream.map(1..5, fn _ -> base <> separator <> suffix() end)
      else
        Stream.concat(
          [base],
          Stream.map(2..Map.get(opts, "maxNumbered", 20)//1, fn n ->
            base <> separator <> Integer.to_string(n)
          end)
        )
      end

    random = Stream.map(1..10, fn _ -> base <> separator <> suffix() <> suffix() end)

    Enum.find(Stream.concat(candidates, random), &(not taken.(&1))) ||
      raise ArgumentError, ~s(No free slug for "#{base}": every candidate was reported taken)
  end

  defp suffix,
    do:
      :rand.uniform(2_176_782_336)
      |> Kernel.-(1)
      |> Integer.to_string(36)
      |> String.downcase()
      |> String.pad_leading(6, "0")
end
