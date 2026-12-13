defmodule Molecule.Feed do
  @moduledoc "RSS 2.0, Atom 1.0 and JSON Feed 1.1 serialization and conditional feed responses."
  alias Molecule.Feed.Podcast

  @types %{
    "rss-2.0" => "application/rss+xml",
    "atom-1.0" => "application/atom+xml",
    "json-feed" => "application/feed+json"
  }
  @formats %{"rss" => "rss-2.0", "atom" => "atom-1.0", "json" => "json-feed"}
  @decl ~s(<?xml version="1.0" encoding="UTF-8"?>)
  defmodule FeedSerializeError do
    defexception [:message, :format]
  end

  defp clean(v), do: String.replace(to_string(v), ~r/[\x00-\x08\x0b\x0c\x0e-\x1f]/, "")
  def escape_xml(v), do: Podcast.escape_xml(clean(v))
  def escape_attr(v), do: escape_xml(v)
  def wrap_cdata(v), do: Podcast.wrap_cdata(clean(v))

  def escape_url(v) do
    s = String.trim(to_string(v))

    case Regex.run(~r/^([a-zA-Z][a-zA-Z0-9+.-]*):/, s) do
      nil ->
        escape_xml(s)

      [_, scheme] ->
        if String.downcase(scheme) in ~w(http https mailto ftp tel),
          do: escape_xml(s),
          else: "about:blank"
    end
  end

  def looks_like_http_url(s), do: is_binary(s) and Regex.match?(~r|^https?://|i, String.trim(s))

  def to_iso(v) do
    Podcast.date(v)
    |> DateTime.to_unix(:millisecond)
    |> DateTime.from_unix!(:millisecond)
    |> DateTime.to_iso8601()
  rescue
    _ -> nil
  end

  def to_rfc822(v) do
    Podcast.format_rfc822(v)
  rescue
    _ -> nil
  end

  def to_hh_mm_ss(v) when is_number(v) and v >= 0 do
    s = Podcast.format_itunes_duration(v)
    if v < 3600, do: "00:" <> s, else: s
  end

  def to_hh_mm_ss(_), do: nil

  def indent(s, n),
    do:
      String.split(s, "\n")
      |> Enum.map_join("\n", fn
        "" -> ""
        line -> String.duplicate(" ", n) <> line
      end)

  defp present(v), do: v not in [nil, "", []]
  defp text(v), do: is_binary(v) and v != ""

  def assert_feed_shape(f, format) do
    fail = fn message -> raise FeedSerializeError, format: format, message: message end
    unless is_map(f), do: fail.("feed must be an object")
    unless text(f["title"]), do: fail.("feed.title is required")
    unless text(f["link"]), do: fail.("feed.link is required")

    if format == "rss-2.0" and !text(f["description"]),
      do: fail.("feed.description is required for RSS 2.0")

    unless is_list(f["items"]), do: fail.("feed.items must be an array")

    for {e, i} <- Enum.with_index(f["items"]) do
      unless is_map(e), do: fail.("feed.items[#{i}] must be an object")
      unless text(e["id"]), do: fail.("feed.items[#{i}].id is required")
      unless is_binary(e["title"]), do: fail.("feed.items[#{i}].title must be a string")
    end

    :ok
  end

  defp xml(k, v), do: "<#{k}>#{escape_xml(v)}</#{k}>"
  defp url(k, v), do: "<#{k}>#{escape_url(v)}</#{k}>"
  defp opt(k, v), do: if(present(v), do: xml(k, v))
  defp data(k, v), do: "<#{k}>#{wrap_cdata(v)}</#{k}>"

  defp join(lines, p),
    do: lines |> List.flatten() |> Enum.reject(&is_nil/1) |> Enum.join(if p, do: "\n", else: "")

  defp group(name, lines, p, attrs \\ "") do
    inner = join(lines, p)
    body = if p, do: "\n" <> indent(inner, 2) <> "\n", else: inner
    "<#{name}#{attrs}>#{body}</#{name}>"
  end

  defp editor(f, name) do
    a = List.first(f["authors"] || []) || %{}

    cond do
      present(a["email"]) and present(a["name"]) ->
        xml(name, a["email"] <> " (" <> a["name"] <> ")")

      present(a["email"]) ->
        xml(name, a["email"])

      name == "author" ->
        opt("dc:creator", a["name"])

      true ->
        nil
    end
  end

  defp cats(f), do: Enum.map(f["categories"] || [], &xml("category", &1))

  defp itunes(it, channel, p) do
    summary = if present(it["summary"]), do: data("itunes:summary", it["summary"])

    [
      opt("itunes:author", it["author"]),
      if(channel, do: summary, else: opt("itunes:duration", to_hh_mm_ss(it["durationSeconds"]))),
      if(Map.has_key?(it, "explicit"), do: xml("itunes:explicit", !!it["explicit"])),
      if(present(it["imageUrl"]), do: ~s(<itunes:image href="#{escape_xml(it["imageUrl"])}"/>)),
      if channel do
        [
          opt("itunes:type", it["type"]),
          if(o = it["owner"],
            do:
              group(
                "itunes:owner",
                [xml("itunes:name", o["name"]), xml("itunes:email", o["email"])],
                p
              )
          ),
          Enum.map(it["categories"] || [], fn c ->
            ~s(<itunes:category text="#{escape_xml(c)}"/>)
          end)
        ]
      else
        [for(k <- ~w(episode season), is_number(it[k]), do: xml("itunes:" <> k, it[k])), summary]
      end
    ]
  end

  defp rss_item(i, p, podcast) do
    group(
      "item",
      [
        xml("title", i["title"]),
        if(present(i["link"]), do: url("link", i["link"])),
        ~s(<guid isPermaLink="#{looks_like_http_url(i["id"])}">#{escape_xml(i["id"])}</guid>),
        opt("pubDate", to_rfc822(i["publishedAt"])),
        editor(i, "author"),
        cats(i),
        if(Map.has_key?(i, "summary"), do: data("description", i["summary"])),
        if(Map.has_key?(i, "content"), do: data("content:encoded", i["content"])),
        Enum.map(i["enclosures"] || [], fn e ->
          length = if is_number(e["length"]), do: e["length"], else: 0

          ~s(<enclosure url="#{escape_xml(e["url"])}" length="#{length}" type="#{escape_xml(e["type"] || "application/octet-stream")}"/>)
        end),
        if(podcast && i["itunes"], do: itunes(i["itunes"], false, p))
      ],
      p
    )
  end

  def serialize_rss2(f, opts \\ %{}) do
    assert_feed_shape(f, "rss-2.0")
    p = opts["pretty"] != false
    podcast = Map.has_key?(f, "itunes")

    attrs =
      ~s( version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom")

    attrs =
      if podcast,
        do: attrs <> ~s( xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"),
        else: attrs

    title = xml("title", f["title"])
    link = url("link", f["link"])

    channel =
      group(
        "channel",
        [
          title,
          link,
          xml("description", f["description"]),
          opt("language", f["language"]),
          opt("copyright", f["copyright"]),
          editor(f, "managingEditor"),
          opt("lastBuildDate", to_rfc822(f["updatedAt"])),
          if(present(f["feedUrl"]),
            do:
              ~s(<atom:link href="#{escape_xml(f["feedUrl"])}" rel="self" type="application/rss+xml"/>)
          ),
          if(present(f["imageUrl"]),
            do: group("image", [url("url", f["imageUrl"]), title, link], p)
          ),
          cats(f),
          if(f["itunes"], do: itunes(f["itunes"], true, p)),
          Enum.map(f["items"], &rss_item(&1, p, podcast))
        ],
        p
      )

    join([opts["xmlDeclaration"] || @decl, group("rss", [channel], p, attrs)], p)
  end

  defp authors(f, p) do
    for a <- f["authors"] || [] do
      group(
        "author",
        [
          xml("name", if(present(a["name"]), do: a["name"], else: "Anonymous")),
          opt("email", a["email"]),
          if(present(a["url"]), do: url("uri", a["url"]))
        ],
        p
      )
    end
  end

  defp alt(s), do: ~s(<link rel="alternate" href="#{escape_xml(s)}"/>)
  defp attr(k, v), do: if(present(v), do: ~s( #{k}="#{escape_xml(v)}"), else: "")

  defp entry(i, p, updated) do
    published = to_iso(i["publishedAt"])

    group(
      "entry",
      [
        xml("id", i["id"]),
        xml("title", i["title"]),
        if(present(i["link"]), do: alt(i["link"])),
        xml("updated", to_iso(i["updatedAt"]) || published || updated),
        opt("published", published),
        authors(i, p),
        Enum.map(i["categories"] || [], fn c -> ~s(<category term="#{escape_xml(c)}"/>) end),
        if(Map.has_key?(i, "summary"),
          do: ~s(<summary type="html">#{wrap_cdata(i["summary"])}</summary>)
        ),
        if Map.has_key?(i, "content") do
          if i["contentIsHtml"] == false,
            do: ~s(<content type="text">#{escape_xml(i["content"])}</content>),
            else: ~s(<content type="html">#{wrap_cdata(i["content"])}</content>)
        end,
        Enum.map(i["enclosures"] || [], fn e ->
          len = if is_number(e["length"]), do: attr("length", e["length"]), else: ""

          ~s(<link rel="enclosure" href="#{escape_xml(e["url"])}" type="#{escape_xml(e["type"] || "application/octet-stream")}"#{len}#{attr("title", e["title"])}/>)
        end)
      ],
      p
    )
  end

  def serialize_atom1(f, opts \\ %{}) do
    assert_feed_shape(f, "atom-1.0")
    p = opts["pretty"] != false
    updated = to_iso(f["updatedAt"]) || to_iso(DateTime.utc_now())

    root =
      group(
        "feed",
        [
          xml("id", f["feedUrl"] || f["link"]),
          xml("title", f["title"]),
          opt("subtitle", f["description"]),
          xml("updated", updated),
          alt(f["link"]),
          if(present(f["feedUrl"]),
            do:
              ~s(<link rel="self" href="#{escape_xml(f["feedUrl"])}" type="application/atom+xml"/>)
          ),
          if(present(f["imageUrl"]), do: [url("logo", f["imageUrl"]), url("icon", f["imageUrl"])]),
          opt("rights", f["copyright"]),
          authors(f, p),
          Enum.map(f["items"], &entry(&1, p, updated))
        ],
        p,
        ~s( xmlns="http://www.w3.org/2005/Atom") <> attr("xml:lang", f["language"])
      )

    join([opts["xmlDeclaration"] || @decl, root], p)
  end

  defp obj(pairs), do: Jason.OrderedObject.new(Enum.reject(pairs, fn {_, v} -> is_nil(v) end))
  defp value(v), do: if(present(v), do: v)

  defp people(f) do
    if present(f["authors"]) do
      for a <- f["authors"],
          do: obj(name: value(a["name"]), url: value(a["url"]), avatar: value(a["avatarUrl"]))
    end
  end

  defp json_item(i) do
    key = if i["contentIsHtml"] == false, do: :content_text, else: :content_html

    attachments =
      if present(i["enclosures"]) do
        for e <- i["enclosures"],
            do:
              obj(
                url: e["url"],
                mime_type: e["type"] || "application/octet-stream",
                size_in_bytes: if(is_number(e["length"]), do: e["length"]),
                duration_in_seconds:
                  if(is_number(e["durationSeconds"]), do: e["durationSeconds"]),
                title: value(e["title"])
              )
      end

    obj(
      [
        id: i["id"],
        title: i["title"],
        url: value(i["link"]),
        external_url: value(i["link"]),
        summary: i["summary"]
      ] ++
        [
          {key, i["content"]},
          date_published: to_iso(i["publishedAt"]),
          date_modified: to_iso(i["updatedAt"]),
          authors: people(i),
          tags: value(i["categories"]),
          attachments: attachments
        ]
    )
  end

  def serialize_json_feed(f, opts \\ %{}) do
    assert_feed_shape(f, "json-feed")

    obj(
      version: "https://jsonfeed.org/version/1.1",
      title: f["title"],
      home_page_url: f["link"],
      feed_url: value(f["feedUrl"]),
      description: value(f["description"]),
      language: value(f["language"]),
      icon: value(f["imageUrl"]),
      favicon: value(f["imageUrl"]),
      authors: people(f),
      items: Enum.map(f["items"], &json_item/1)
    )
    |> Jason.encode!(pretty: opts["pretty"] == true)
  end

  def serialize_feed(f, "rss-2.0"), do: serialize_rss2(f)
  def serialize_feed(f, "atom-1.0"), do: serialize_atom1(f)
  def serialize_feed(f, _), do: serialize_json_feed(f)

  defp etag(body) do
    h =
      for <<ch::16 <- :unicode.characters_to_binary(body, :utf8, :utf16)>>, reduce: 5381 do
        n -> Bitwise.band(Bitwise.bxor(n * 33, ch), 0xFFFFFFFF)
      end

    "\"" <> String.downcase(Integer.to_string(h, 36)) <> "\""
  end

  def create_feed_handler(load, opts \\ []) do
    ttl = Keyword.get(opts, :cache_ttl_ms, 60000)
    formats = Map.merge(@formats, opts[:extensions] || %{})
    {:ok, cache} = Agent.start_link(fn -> %{} end)

    fn
      :close ->
        Agent.stop(cache)

      req ->
        format = formats[String.downcase(req["extension"] || "")]

        if format do
          now = System.monotonic_time(:millisecond)

          try do
            {tag, body} =
              case Agent.get(cache, &Map.get(&1, format)) do
                {time, data} when ttl > 0 and now - time <= ttl ->
                  data

                _ ->
                  body = serialize_feed(load.(), format)
                  data = {etag(body), body}
                  if ttl > 0, do: Agent.update(cache, &Map.put(&1, format, {now, data}))
                  data
              end

            if tag == req["ifNoneMatch"] do
              %{status: 304, headers: %{"ETag" => tag}, body: ""}
            else
              control = if ttl > 0, do: "public, max-age=#{div(ttl, 1000)}", else: "no-store"

              %{
                status: 200,
                headers: %{
                  "ETag" => tag,
                  "Content-Type" => @types[format] <> "; charset=utf-8",
                  "Cache-Control" => control
                },
                body: body
              }
            end
          rescue
            e ->
              if opts[:on_error], do: opts[:on_error].(e)
              %{status: 503, headers: %{}, body: ""}
          end
        else
          %{status: 404, headers: %{}, body: ""}
        end
    end
  end
end
