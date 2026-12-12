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
    separator = opts["separator"] || "-"
    limit = opts["maxLength"] || 80

    slug =
      text
      |> String.normalize(:nfkd)
      |> String.replace(~r/\p{M}+/u, "")
      |> String.downcase()
      |> String.replace(~r/[ßæœøđðþłı]/u, &Map.fetch!(@folds, &1))
      |> String.split(~r/[^a-z0-9]+/, trim: true)
      |> Enum.join(separator)

    cut =
      cond do
        separator == "" ->
          ""

        units(slug) > limit ->
          prefix =
            truncate(
              slug,
              if(trunc(limit) < 0, do: max(0, units(slug) + trunc(limit)), else: trunc(limit))
            )

          case List.last(:binary.matches(prefix, separator)) do
            nil ->
              if limit <= -2, do: truncate(prefix, units(prefix) - 1), else: prefix

            {index, _} ->
              whole = binary_part(prefix, 0, index)
              if units(whole) >= limit / 2, do: whole, else: prefix
          end

        true ->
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
    separator = opts["separator"] || "-"

    base =
      case slugify(text, opts) do
        "" -> if(opts["fallback"] in [nil, ""], do: "item", else: opts["fallback"])
        value -> value
      end

    candidates =
      if opts["alwaysSuffix"] do
        Stream.map(1..5, fn _ -> base <> separator <> suffix() end)
      else
        Stream.concat(
          [base],
          Stream.map(2..trunc(opts["maxNumbered"] || 20)//1, fn n ->
            base <> separator <> Integer.to_string(n)
          end)
        )
      end

    random = Stream.map(1..10, fn _ -> base <> separator <> suffix() <> suffix() end)

    Enum.find(Stream.concat(candidates, random), &(not taken.(&1))) ||
      raise ArgumentError, ~s(No free slug for "#{base}": every candidate was reported taken)
  end

  def unique_in_table(table, column, text, opts \\ %{}) do
    import Ecto.Query
    repo = Molecule.Database.repo()

    unique(
      text,
      fn slug ->
        query =
          from(row in table,
            where: fragment("? = ?", identifier(^column), ^slug),
            select: row.id,
            limit: 1
          )

        case repo.one(query) do
          nil -> false
          id -> id != opts["excludeId"]
        end
      end,
      opts
    )
  end

  defp suffix,
    do:
      :rand.uniform(2_176_782_336)
      |> Kernel.-(1)
      |> Integer.to_string(36)
      |> String.downcase()
      |> String.pad_leading(6, "0")
end
