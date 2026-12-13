defmodule Molecule.Feed.Parser do
  @moduledoc """
  Normalize RSS, RDF, Atom and JSON feeds. The npm-compatible HTML filter removes
  common active content. Escape untrusted text at the rendering boundary.
  """
  alias Molecule.Feed

  defmodule FeedParseError do
    defexception [:format, :message]
  end

  def detect_feed_format(body, content_type \\ nil) do
    head = body |> String.trim_leading() |> String.slice(0, 2048)

    cond do
      String.contains?(String.downcase(content_type || ""), "json") or
          String.starts_with?(head, ["{", "["]) ->
        "json-feed"

      Regex.match?(~r/<rss\b/i, head) ->
        "rss-2.0"

      Regex.match?(~r/<feed\b/i, head) ->
        "atom-1.0"

      Regex.match?(~r/<(?:rdf:)?RDF\b/i, head) ->
        "rdf-1.0"

      true ->
        nil
    end
  end

  def sanitize_html(nil), do: nil

  def sanitize_html(s) do
    s
    |> String.replace(~r|<script\b[^>]*>.*?</script\s*>|is, "")
    |> String.replace(~r|<script\b[^>]*>|i, "")
    |> String.replace(~r|</script\s*>|i, "")
    |> String.replace(~r|<style\b[^>]*>.*?</style\s*>|is, "")
    |> String.replace(~r|<style\b[^>]*>|i, "")
    |> String.replace(~r|</style\s*>|i, "")
    |> String.replace(~r/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, "")
    |> String.replace(
      ~r/(\s(?:href|src|xlink:href|action|formaction))\s*=\s*("|')\s*javascript:[^"']*\2/i,
      "\\1=\\2#\\2"
    )
  end

  def parse_feed(body, opts \\ %{}) do
    if !is_binary(body) or String.trim(body) == "",
      do: raise(FeedParseError, message: "Feed body is empty")

    fmt = opts["format"] || detect_feed_format(body, opts["contentType"])

    case fmt do
      nil ->
        raise FeedParseError,
          message: "Unable to detect feed format — pass options.format to override"

      "json-feed" ->
        json(body)

      kind when kind in ["rss-2.0", "atom-1.0", "rdf-1.0"] ->
        xml(body, kind)

      _ ->
        raise FeedParseError, message: "Unsupported feed format: #{fmt}"
    end
    |> normalize(fmt, opts["sanitizeHtml"] != false)
  end

  defp json(body) do
    case Jason.decode(body) do
      {:ok, m} when is_map(m) ->
        {m, objects(m["items"])}

      {:ok, l} when is_list(l) ->
        {%{}, []}

      {:ok, _} ->
        raise FeedParseError, format: "json-feed", message: "JSON Feed body is not an object"

      {:error, e} ->
        raise FeedParseError,
          format: "json-feed",
          message: "Invalid JSON Feed body: #{Exception.message(e)}"
    end
  end

  defp objects(v) when is_list(v), do: Enum.filter(v, &is_map/1)
  defp objects(_), do: []

  defp xml(body, kind) do
    if Regex.match?(~r/<!DOCTYPE\s/i, body),
      do: raise(FeedParseError, format: kind, message: "XML parse error: DTD disabled")

    case Saxy.SimpleForm.parse_string(body) do
      {:ok, {name, _, _} = root} ->
        m = node_map(root)

        case {kind, name} do
          {"rss-2.0", "rss"} ->
            c = first(m, "channel")
            {c, many(c, "item")}

          {"rdf-1.0", tag} when tag in ["rdf:RDF", "RDF"] ->
            {first(m, "channel"), many(m, "item")}

          {"atom-1.0", "feed"} ->
            {m, many(m, "entry")}

          _ ->
            {%{}, []}
        end

      {:error, e} ->
        raise FeedParseError, format: kind, message: "XML parse error: #{Exception.message(e)}"
    end
  end

  defp node_map({_, attrs, children}) do
    {text, elements} = Enum.split_with(children, &is_binary/1)
    nodes = Enum.group_by(elements, &elem(&1, 0), &node_map/1)
    Map.merge(nodes, %{attrs: Map.new(attrs), text: trim(Enum.join(text))})
  end

  defp many(m, key), do: m[key] || []
  defp first(m, k), do: List.first(many(m, k)) || %{}

  defp trim(v) when is_binary(v) do
    case String.trim(v) do
      "" -> nil
      s -> s
    end
  end

  defp trim(_), do: nil
  defp attr(m, k), do: trim(get_in(m, [:attrs, k]))
  defp t(m, keys) when is_list(keys), do: Enum.find_value(keys, &t(m, &1))
  defp t(m, k), do: Enum.find_value(many(m, k), & &1[:text])
  defp j(m, keys), do: Enum.find_value(keys, &trim(m[&1]))

  defp atom_link(m, rel),
    do:
      Enum.find_value(many(m, "link"), fn e ->
        if (attr(e, "rel") || "alternate") == rel, do: attr(e, "href") || e[:text]
      end)

  defp atom_author(m) do
    a = first(m, "author")
    t(a, ~w(name email)) || a[:text]
  end

  defp json_author([a | _]), do: json_author(a)
  defp json_author(a) when is_map(a), do: j(a, ~w(name url))
  defp json_author(a), do: trim(a)

  defp fields(m, "json-feed") do
    %{
      title: if(is_binary(m["title"]), do: m["title"]),
      description: trim(m["description"]),
      link: trim(m["home_page_url"]),
      feedUrl: trim(m["feed_url"]),
      language: trim(m["language"]),
      author: json_author(m["author"] || m["authors"]),
      imageUrl: j(m, ~w(icon favicon))
    }
  end

  defp fields(m, "atom-1.0") do
    %{
      title: t(m, "title"),
      description: t(m, ~w(subtitle summary)),
      link: atom_link(m, "alternate"),
      feedUrl: atom_link(m, "self"),
      language: attr(m, "xml:lang") || t(m, "language"),
      updatedAt: Feed.to_iso(t(m, "updated")),
      author: atom_author(m),
      copyright: t(m, "rights"),
      imageUrl: t(m, ~w(logo icon))
    }
  end

  defp fields(m, "rdf-1.0") do
    %{
      title: t(m, "title"),
      description: t(m, "description"),
      link: t(m, "link"),
      language: t(m, ~w(dc:language language)),
      updatedAt: Feed.to_iso(t(m, ~w(dc:date lastBuildDate))),
      author: t(m, ~w(dc:creator managingEditor)),
      copyright: t(m, ~w(dc:rights copyright))
    }
  end

  defp fields(m, "rss-2.0") do
    %{
      title: t(m, "title"),
      description: t(m, "description"),
      link: t(m, "link"),
      language: t(m, "language"),
      updatedAt: Feed.to_iso(t(m, "lastBuildDate")) || Feed.to_iso(t(m, "pubDate")),
      author: t(m, ~w(managingEditor itunes:author)),
      copyright: t(m, "copyright"),
      imageUrl: t(first(m, "image"), "url") || attr(first(m, "itunes:image"), "href"),
      feedUrl: attr(first(m, "atom:link"), "href") || attr(first(m, "atom10:link"), "href")
    }
  end

  defp compact(m), do: Map.reject(m, fn {_, v} -> v in [nil, []] end)

  defp normalize({m, entries}, fmt, sanitize) do
    f = fields(m, fmt)

    items =
      for raw <- entries do
        e = item(raw, fmt)
        title = e.title || ""

        id =
          e[:id] || e.link ||
            :crypto.hash(:sha, [title, 1, e.publishedAt || ""]) |> Base.encode16(case: :lower)

        safe = fn v -> if sanitize, do: trim_empty(sanitize_html(v)), else: v end

        e
        |> Map.merge(%{
          id: id,
          title: title,
          summary: safe.(e.summary),
          content: safe.(e.content),
          categories: Enum.reject(e.categories, &is_nil/1)
        })
        |> compact()
      end

    %{feed: compact(Map.merge(f, %{format: fmt, title: f.title || ""})), items: items}
  end

  defp trim_empty(""), do: nil
  defp trim_empty(v), do: v
  defp nonnegative(n) when is_number(n) and n >= 0, do: n
  defp nonnegative(_), do: nil

  defp number(s) do
    case Float.parse(s || "") do
      {n, ""} -> if n == trunc(n), do: trunc(n), else: n
      _ -> nil
    end
  end

  defp duration(s) do
    parts = String.split(s || "", ":") |> Enum.map(&number(String.trim(&1)))

    cond do
      Enum.any?(parts, &is_nil/1) -> nil
      length(parts) in [2, 3] -> Enum.reduce(parts, 0, &(&1 + 60 * &2))
      Regex.match?(~r/^\d+$/, s) -> hd(parts)
      true -> nil
    end
  end

  defp item(m, "json-feed") do
    enclosures =
      for e <- objects(m["attachments"]), url = trim(e["url"]) do
        compact(%{
          url: url,
          type: trim(e["mime_type"]),
          length: nonnegative(e["size_in_bytes"]),
          title: trim(e["title"]),
          durationSeconds: nonnegative(e["duration_in_seconds"])
        })
      end

    tags =
      if is_list(m["tags"]), do: Enum.filter(m["tags"], &(is_binary(&1) and &1 != "")), else: []

    %{
      title: trim(m["title"]),
      id: trim(m["id"]),
      link: j(m, ~w(url external_url)),
      summary: trim(m["summary"]),
      content: j(m, ~w(content_html content_text)),
      publishedAt: Feed.to_iso(trim(m["date_published"])),
      updatedAt: Feed.to_iso(trim(m["date_modified"])),
      author: json_author(m["author"] || m["authors"]),
      categories: tags,
      enclosures: enclosures
    }
  end

  defp item(m, "rss-2.0") do
    time = duration(t(m, "itunes:duration"))

    enclosures =
      for e <- many(m, "enclosure"), url = attr(e, "url") do
        compact(%{
          url: url,
          type: attr(e, "type"),
          length: nonnegative(number(attr(e, "length"))),
          durationSeconds: time
        })
      end

    cats =
      Enum.map(many(m, "category"), & &1.text) ++
        Enum.map(many(m, "itunes:category"), &attr(&1, "text"))

    %{
      title: t(m, "title"),
      id: t(m, "guid"),
      link: t(m, "link"),
      summary: t(m, "description"),
      content: t(m, ~w(content:encoded content xhtml:body)),
      publishedAt: Feed.to_iso(t(m, "pubDate")),
      updatedAt: Feed.to_iso(t(m, ~w(atom:updated dc:date updated))),
      author: t(m, ~w(dc:creator itunes:author)),
      categories: cats,
      enclosures: enclosures
    }
  end

  defp item(m, "atom-1.0") do
    enclosures =
      for e <- many(m, "link"), attr(e, "rel") == "enclosure", url = attr(e, "href") do
        compact(%{
          url: url,
          type: attr(e, "type"),
          length: nonnegative(number(attr(e, "length"))),
          title: attr(e, "title")
        })
      end

    cats = Enum.map(many(m, "category"), &(attr(&1, "term") || attr(&1, "label") || &1.text))

    %{
      title: t(m, "title"),
      id: t(m, "id"),
      link: atom_link(m, "alternate"),
      summary: t(m, "summary"),
      content: t(m, "content"),
      publishedAt: Feed.to_iso(t(m, ~w(published issued))),
      updatedAt: Feed.to_iso(t(m, ~w(updated modified))),
      author: atom_author(m),
      categories: cats,
      enclosures: enclosures
    }
  end

  defp item(m, "rdf-1.0") do
    cats = Enum.map(many(m, "dc:subject") ++ many(m, "category"), & &1.text)

    %{
      title: t(m, "title"),
      link: t(m, "link"),
      summary: t(m, "description"),
      content: t(m, "content:encoded"),
      publishedAt: Feed.to_iso(t(m, ~w(dc:date pubDate))),
      author: t(m, "dc:creator"),
      categories: cats
    }
  end
end
