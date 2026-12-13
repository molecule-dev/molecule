# frozen_string_literal: true

require_relative 'xml'

module Molecule
  module Feeds
    # RSS with the iTunes and optional Podcast Index extensions.
    module Podcast
      extend Xml

      NAMESPACES = 'xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" ' \
                   'xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/"'
      PODCAST = 'xmlns:podcast="https://podcastindex.org/namespace/1.0"'

      class << self
        def format_itunes_duration(seconds)
          unless seconds.is_a?(Numeric) && seconds.finite? && seconds >= 0
            raise RangeError, "formatItunesDuration: seconds must be a non-negative finite number, got #{seconds}"
          end

          hours, rest = seconds.floor.divmod(3600)
          parts = rest.divmod(60)
          parts.unshift(hours) if hours.positive?
          parts.map { |n| n.to_s.rjust(2, '0') }.join(':')
        end

        def serialize_podcast_rss(show, options = {})
          include_ns = options[:includePodcastNamespace] != false
          date = options[:buildDate] || show[:lastBuildDate] || Time.now
          namespaces = include_ns ? "#{NAMESPACES} #{PODCAST}" : NAMESPACES
          items = show.fetch(:episodes).map { |item| episode(item, include_ns) }
          [Xml::DECLARATION, %(<rss version="2.0" #{namespaces}>), '<channel>',
           channel(show, date), metadata(show), items, '</channel>', '</rss>'].flatten.compact.join("\n")
        end

        def create_podcast_feed_handler(load:, serializer_options: {})
          lambda do |request|
            show = load.call(request.dig(:params, :id))
            unless show
              next({ status: 404, headers: { 'Content-Type' => 'text/plain; charset=utf-8' },
                     body: 'Podcast not found' })
            end

            { status: 200, headers: { 'Content-Type' => 'application/rss+xml; charset=utf-8' },
              body: serialize_podcast_rss(show, serializer_options) }
          end
        end

        private

        def channel(show, date)
          [tag('title', show[:title]), tag('link', show[:link]), cdata('description', show[:description]),
           tag('language', show[:language] || 'en'), tag('lastBuildDate', format_rfc822(date)),
           tag('generator', '@molecule/api-feed-podcast'), optional('copyright', show[:copyright]),
           channel_author(show),
           cdata('itunes:summary', show[:description])]
        end

        def channel_author(show)
          [feed_link(show[:feedUrl]), optional('itunes:author', show[:author])]
        end

        def feed_link(url)
          element('atom:link', href: url, rel: 'self', type: 'application/rss+xml') if present?(url)
        end

        def metadata(show)
          [cover(show), Array(show[:categories]).map { |item| category(item) },
           tag('itunes:explicit', show[:explicit] == true), optional('itunes:type', show[:type]), owner(show[:owner])]
        end

        def cover(show)
          return unless present?(show[:imageUrl])

          [element('itunes:image', href: show[:imageUrl]), '<image>', tag('url', show[:imageUrl]),
           tag('title', show[:title]), tag('link', show[:link]), '</image>']
        end

        def owner(person)
          return unless person

          ['<itunes:owner>', tag('itunes:name', person[:name]), tag('itunes:email', person[:email]), '</itunes:owner>']
        end

        def category(item)
          return element('itunes:category', text: item[:text]) unless present?(item[:subText])

          [%(<itunes:category text="#{escape_xml(item[:text])}">),
           element('itunes:category', text: item[:subText]), '</itunes:category>']
        end

        def episode(item, include_ns)
          date = format_rfc822(item[:publishedAt]) if present?(item[:publishedAt])
          ['<item>', identity(item),
           optional('link', item[:link]), optional('pubDate', date), optional('itunes:author', item[:author]),
           description(item), numbering(item), enclosure(item[:enclosure]),
           (transcripts(item[:transcripts]) if include_ns), '</item>']
        end

        def identity(item)
          [tag('title', item[:title]), %(<guid isPermaLink="false">#{escape_xml(item[:guid])}</guid>)]
        end

        def description(item)
          lines = []
          if item.key?(:description)
            lines << cdata('description', item[:description]) << cdata('itunes:summary', item[:description])
          end
          lines << cdata('content:encoded', item[:contentEncoded]) if item.key?(:contentEncoded)
          lines << element('itunes:image', href: item[:imageUrl]) if present?(item[:imageUrl])
          lines
        end

        def numbering(item)
          duration = format_itunes_duration(item[:durationSeconds]) if item.key?(:durationSeconds)
          [optional('itunes:duration', duration), optional('itunes:episode', item[:episodeNumber]),
           optional('itunes:season', item[:seasonNumber]), tag('itunes:episodeType', item[:episodeType] || 'full'),
           optional('itunes:explicit', item[:explicit])]
        end

        def enclosure(file)
          element('enclosure', url: file[:url], length: [0, file[:length].floor].max, type: file[:type])
        end

        def transcripts(items)
          Array(items).map do |record|
            attributes = record.slice(:language, :rel).select { |_, v| present?(v) }
            element('podcast:transcript', url: record[:url], type: record[:type], **attributes)
          end
        end
      end
    end
  end
end
