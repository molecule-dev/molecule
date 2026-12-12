defmodule Molecule.Feed.Podcast do
  @moduledoc "RSS 2.0 podcast channels with iTunes metadata and optional Podcast Index transcripts."

  def escape_xml(value) do
    to_string(value)
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
    |> String.replace("\"", "&quot;")
    |> String.replace("'", "&apos;")
  end

  def wrap_cdata(value),
    do: "<![CDATA[" <> String.replace(to_string(value), "]]>", "]]]]><![CDATA[>") <> "]]>"

  def format_itunes_duration(n) when is_number(n) and n >= 0 do
    total = floor(n)
    hours = div(total, 3600)
    minutes = rem(div(total, 60), 60)
    fields = if hours > 0, do: [hours, minutes, rem(total, 60)], else: [minutes, rem(total, 60)]
    Enum.map_join(fields, ":", &String.pad_leading(to_string(&1), 2, "0"))
  end

  def format_itunes_duration(n),
    do:
      raise(
        ArgumentError,
        "formatItunesDuration: seconds must be a non-negative finite number, got #{n}"
      )

  def format_rfc822(%DateTime{} = dt),
    do: Calendar.strftime(DateTime.shift_zone!(dt, "Etc/UTC"), "%a, %d %b %Y %H:%M:%S GMT")

  def format_rfc822(s), do: format_rfc822(date(s))
  def date(%DateTime{} = dt), do: dt

  def date(s) when is_binary(s) do
    with {:error, _} <- DateTime.from_iso8601(s),
         {:error, _} <- NaiveDateTime.from_iso8601(s),
         {:error, _} <- Date.from_iso8601(s),
         {:error, _} <- Req.Utils.parse_http_date(s) do
      raise ArgumentError, "formatRfc822: invalid date input #{Jason.encode!(s)}"
    else
      {:ok, dt, _} -> dt
      {:ok, %Date{} = d} -> DateTime.new!(d, ~T[00:00:00])
      {:ok, %NaiveDateTime{} = dt} -> DateTime.from_naive!(dt, "Etc/UTC")
      {:ok, dt} -> dt
    end
  end

  defp tag(name, value), do: "<#{name}>#{escape_xml(value)}</#{name}>"
  defp optional(_, v) when v in [nil, ""], do: nil
  defp optional(name, v), do: tag(name, v)
  defp data(name, value), do: "<#{name}>#{wrap_cdata(value)}</#{name}>"
  defp image(url) when url not in [nil, ""], do: ~s(<itunes:image href="#{escape_xml(url)}"/>)
  defp image(_), do: nil

  defp category(%{"text" => text, "subText" => sub}) when sub not in [nil, ""],
    do: [
      ~s(<itunes:category text="#{escape_xml(text)}">),
      category(%{"text" => sub}),
      "</itunes:category>"
    ]

  defp category(c), do: ~s(<itunes:category text="#{escape_xml(c["text"])}"/>)

  defp transcript(t) do
    attrs =
      for k <- ~w(url type language rel),
          k in ["url", "type"] or t[k] not in [nil, ""],
          do: ~s( #{k}="#{escape_xml(t[k])}")

    "<podcast:transcript" <> Enum.join(attrs) <> "/>"
  end

  defp episode(e, ns) do
    enc = e["enclosure"]

    [
      "<item>",
      tag("title", e["title"]),
      ~s(<guid isPermaLink="false">#{escape_xml(e["guid"])}</guid>),
      optional("link", e["link"]),
      if(e["publishedAt"] not in [nil, ""], do: tag("pubDate", format_rfc822(e["publishedAt"]))),
      optional("itunes:author", e["author"]),
      if(Map.has_key?(e, "description"),
        do: [data("description", e["description"]), data("itunes:summary", e["description"])]
      ),
      if(Map.has_key?(e, "contentEncoded"), do: data("content:encoded", e["contentEncoded"])),
      image(e["imageUrl"]),
      if(e["durationSeconds"],
        do: tag("itunes:duration", format_itunes_duration(e["durationSeconds"]))
      ),
      optional("itunes:episode", e["episodeNumber"]),
      optional("itunes:season", e["seasonNumber"]),
      tag("itunes:episodeType", e["episodeType"] || "full"),
      if(Map.has_key?(e, "explicit"), do: tag("itunes:explicit", !!e["explicit"])),
      ~s(<enclosure url="#{escape_xml(enc["url"])}" length="#{max(0, floor(enc["length"]))}" type="#{escape_xml(enc["type"])}"/>),
      if(ns, do: Enum.map(e["transcripts"] || [], &transcript/1)),
      "</item>"
    ]
  end

  def serialize_podcast_rss(p, opts \\ %{}) do
    ns = opts["includePodcastNamespace"] != false
    extra = if ns, do: ~s( xmlns:podcast="https://podcastindex.org/namespace/1.0"), else: ""
    date = opts["buildDate"] || p["lastBuildDate"] || DateTime.utc_now()
    title = tag("title", p["title"])
    link = tag("link", p["link"])

    [
      ~s(<?xml version="1.0" encoding="UTF-8"?>),
      ~s(<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/"#{extra}>),
      "<channel>",
      title,
      link,
      data("description", p["description"]),
      tag("language", p["language"] || "en"),
      tag("lastBuildDate", format_rfc822(date)),
      tag("generator", "@molecule/api-feed-podcast"),
      optional("copyright", p["copyright"]),
      if(p["feedUrl"] not in [nil, ""],
        do:
          ~s(<atom:link href="#{escape_xml(p["feedUrl"])}" rel="self" type="application/rss+xml"/>)
      ),
      optional("itunes:author", p["author"]),
      data("itunes:summary", p["description"]),
      if(image(p["imageUrl"]),
        do: [image(p["imageUrl"]), "<image>", tag("url", p["imageUrl"]), title, link, "</image>"]
      ),
      Enum.map(p["categories"] || [], &category/1),
      tag("itunes:explicit", !!p["explicit"]),
      optional("itunes:type", p["type"]),
      if(owner = p["owner"],
        do: [
          "<itunes:owner>",
          tag("itunes:name", owner["name"]),
          tag("itunes:email", owner["email"]),
          "</itunes:owner>"
        ]
      ),
      Enum.map(p["episodes"], &episode(&1, ns)),
      "</channel>",
      "</rss>"
    ]
    |> List.flatten()
    |> Enum.reject(&is_nil/1)
    |> Enum.join("\n")
  end

  def create_podcast_feed_handler(load, opts \\ %{}) do
    fn %{"params" => %{"id" => id}} ->
      case load.(id) do
        nil ->
          %{
            status: 404,
            headers: %{"Content-Type" => "text/plain; charset=utf-8"},
            body: "Podcast not found"
          }

        p ->
          %{
            status: 200,
            headers: %{"Content-Type" => "application/rss+xml; charset=utf-8"},
            body: serialize_podcast_rss(p, opts)
          }
      end
    end
  end
end
