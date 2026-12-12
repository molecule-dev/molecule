defmodule Molecule.Sitemap.XML do
  @moduledoc "Supervised URL accumulator and XML serializers for sitemaps, RSS and Atom."
  use Agent
  @behaviour Molecule.Sitemap
  @xml ~s|<?xml version="1.0" encoding="UTF-8"?>|
  @ns ~s|xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"|
  def start_link(opts), do: Agent.start_link(fn -> {opts, []} end, Keyword.take(opts, [:name]))
  @impl true
  def add_url(pid, url), do: Agent.update(pid, fn {opts, urls} -> {opts, [url | urls]} end)
  @impl true
  def generate(pid) do
    {opts, urls} =
      Agent.get_and_update(pid, fn {opts, urls} -> {{opts, Enum.reverse(urls)}, {opts, []}} end)

    pretty = opts[:pretty]

    xsl =
      if opts[:xsl_url] in [nil, ""],
        do: "",
        else:
          nl(pretty) <> ~s|<?xml-stylesheet type="text/xsl" href="#{escape(opts[:xsl_url])}"?>|

    ns =
      for {key, ns} <- [
            {"alternates", ~s|xmlns:xhtml="http://www.w3.org/1999/xhtml"|},
            {"images", ~s|xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"|}
          ],
          Enum.any?(urls, &(&1[key] not in [nil, []])),
          do: ns

    entries = Enum.map_join(urls, nl(pretty), &url(&1, pretty))

    @xml <>
      xsl <> nl(pretty) <> wrap("urlset", entries, pretty, 0, " " <> Enum.join([@ns | ns], " "))
  end

  defp url(data, p) do
    lines = [
      tag("loc", data["loc"]),
      tag("lastmod", data["lastmod"]),
      tag("changefreq", data["changefreq"]),
      tag("priority", data["priority"])
    ]

    links =
      for alt <- data["alternates"] || [],
          do:
            ~s|<xhtml:link rel="alternate" hreflang="#{escape(alt["hreflang"])}" href="#{escape(alt["href"])}"/>|

    images =
      for img <- data["images"] || [] do
        children = for k <- ~w(loc caption title), do: tag("image:" <> k, img[k])

        "<image:image>" <>
          nl(p) <> join(children, p, 4) <> nl(p) <> indent(p, 3) <> "</image:image>"
      end

    wrap("url", join(lines ++ links ++ images, p, 2), p, 1)
  end

  @impl true
  def generate_index(pid, urls) do
    p = pretty(pid)
    entries = Enum.map_join(urls, nl(p), &wrap("sitemap", join([tag("loc", &1)], p, 2), p, 1))
    @xml <> nl(p) <> wrap("sitemapindex", entries, p, 0, " " <> @ns)
  end

  @impl true
  def rss(pid, feed) do
    p = pretty(pid)
    channel = join(tags(feed, ~w(title description link language)), p, 2)

    items =
      Enum.map_join(feed["items"], nl(p), fn item ->
        lines =
          tags(item, ~w(title description link)) ++
            [
              tag("pubDate", rfc822(item["pubDate"])),
              tag("guid", item["guid"] || item["link"]),
              tag("author", item["author"])
            ] ++ Enum.map(item["categories"] || [], &tag("category", &1))

        wrap("item", join(lines, p, 3), p, 2)
      end)

    @xml <>
      nl(p) <>
      wrap("rss", wrap("channel", append(channel, items, p), p, 1), p, 0, ~s| version="2.0"|)
  end

  @impl true
  def atom(pid, feed) do
    p = pretty(pid)

    head =
      join(
        tags(feed, ~w(title subtitle)) ++
          [
            link(feed["link"]),
            tag("id", feed["id"]),
            tag("updated", feed["updated"]),
            author(feed["author"], p, 1)
          ],
        p,
        1
      )

    entries =
      Enum.map_join(feed["entries"], nl(p), fn item ->
        content =
          if item["content"] not in [nil, ""],
            do: ~s|<content type="html">#{escape(item["content"])}</content>|,
            else: ""

        categories = for c <- item["categories"] || [], do: ~s|<category term="#{escape(c)}"/>|

        lines =
          [
            tag("title", item["title"]),
            link(item["link"]),
            tag("id", item["id"] || item["link"]),
            tag("updated", item["updated"]),
            tag("summary", item["summary"]),
            content,
            author(item["author"], p, 3)
          ] ++ categories

        wrap("entry", join(lines, p, 2), p, 1)
      end)

    @xml <>
      nl(p) <>
      wrap("feed", append(head, entries, p), p, 0, ~s| xmlns="http://www.w3.org/2005/Atom"|)
  end

  defp author(nil, _, _), do: ""

  defp author(a, p, i),
    do:
      "<author>" <>
        nl(p) <>
        join(tags(a, ~w(name email uri)), p, i + 1) <> nl(p) <> indent(p, i) <> "</author>"

  defp append(head, "", _), do: head
  defp append(head, items, p), do: head <> nl(p) <> items
  defp pretty(pid), do: Agent.get(pid, fn {opts, _} -> opts[:pretty] end)
  defp nl(p), do: if(p, do: "\n", else: "")
  defp indent(p, n), do: if(p, do: String.duplicate("  ", n), else: "")

  defp wrap(name, body, p, i, attrs \\ ""),
    do:
      indent(p, i) <>
        "<#{name}#{attrs}>" <> nl(p) <> body <> nl(p) <> indent(p, i) <> "</#{name}>"

  defp join(lines, p, i),
    do: lines |> Enum.reject(&(&1 == "")) |> Enum.map_join("\n", &(indent(p, i) <> &1))

  defp tags(obj, keys), do: Enum.map(keys, &tag(&1, obj[&1]))
  defp tag(_, value) when value in [nil, ""], do: ""

  defp tag(name, %DateTime{} = dt),
    do:
      tag(
        name,
        DateTime.to_iso8601(DateTime.from_unix!(DateTime.to_unix(dt, :millisecond), :millisecond))
      )

  defp tag(name, v) when is_float(v) and trunc(v) == v, do: tag(name, trunc(v))
  defp tag(name, v), do: "<#{name}>" <> escape(to_string(v)) <> "</#{name}>"
  defp link(value), do: ~s|<link href="#{escape(value)}"/>|

  defp escape(s),
    do:
      s
      |> String.replace("&", "&amp;")
      |> String.replace("<", "&lt;")
      |> String.replace(">", "&gt;")
      |> String.replace("\"", "&quot;")
      |> String.replace("'", "&apos;")

  defp rfc822(v) when v in [nil, ""], do: nil
  defp rfc822(%DateTime{} = dt), do: Calendar.strftime(dt, "%a, %d %b %Y %H:%M:%S GMT")

  defp rfc822(s) do
    case DateTime.from_iso8601(s) do
      {:ok, dt, _} ->
        rfc822(dt)

      _ ->
        case Date.from_iso8601(s) do
          {:ok, date} -> rfc822(DateTime.new!(date, ~T[00:00:00]))
          _ -> "Invalid Date"
        end
    end
  end
end
