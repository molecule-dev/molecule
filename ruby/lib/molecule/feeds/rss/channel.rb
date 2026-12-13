# frozen_string_literal: true

require_relative 'utilities'

module Molecule
  module Feeds
    # iTunes channel and episode extensions use different field order and duration formats.
    module Itunes
      private

      def podcast(info)
        return unless info

        [optional('itunes:author', info[:author]), summary(info), optional('itunes:explicit', info[:explicit]),
         artwork(info), optional('itunes:type', info[:type]), owner(info[:owner]),
         Array(info[:categories]).map { |name| element('itunes:category', text: name) }]
      end

      def episode(info)
        return unless @feed.key?(:itunes) && info

        [optional('itunes:author', info[:author]), optional('itunes:duration', to_hh_mm_ss(info[:durationSeconds])),
         optional('itunes:explicit', info[:explicit]), artwork(info), numbers(info), summary(info)]
      end

      def numbers(info)
        %i[episode season].map do |key|
          value = info[key]
          tag("itunes:#{key}", value) if value.is_a?(Numeric) && value.finite?
        end
      end

      def summary(info)
        cdata('itunes:summary', info[:summary]) if present?(info[:summary])
      end

      def artwork(info)
        element('itunes:image', href: info[:imageUrl]) if present?(info[:imageUrl])
      end

      def owner(person)
        return unless person

        section('itunes:owner', [tag('itunes:name', person[:name]), tag('itunes:email', person[:email])])
      end
    end

    # RSS 2.0 with Atom self-links and Dublin Core author fallback.
    class Channel < Writer
      include Itunes

      ATTRS = ' version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" ' \
              'xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom"'
      ITUNES = ' xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"'

      def render
        attrs = @feed.key?(:itunes) ? ATTRS + ITUNES : ATTRS
        items = @feed[:items].map { |item| entry(item) }
        parts = [header, metadata, categories(@feed), podcast(@feed[:itunes]), items]
        [@declaration, section('rss', section('channel', parts), attrs)].join(@separator)
      end

      private

      def header
        [tag('title', @feed[:title]), link('link', @feed[:link]), tag('description', @feed[:description]),
         optional('language', @feed[:language]), optional('copyright', @feed[:copyright])]
      end

      def metadata
        url = @feed[:feedUrl]
        own = element('atom:link', href: url, rel: 'self', type: 'application/rss+xml') if present?(url)
        [author(@feed, 'managingEditor'), optional('lastBuildDate', to_rfc822(@feed[:updatedAt])), own, image]
      end

      def image
        return unless present?(@feed[:imageUrl])

        section('image', [link('url', @feed[:imageUrl]), tag('title', @feed[:title]), link('link', @feed[:link])])
      end

      def author(record, key)
        person = record[:authors]&.first
        return unless person

        email, name = person.values_at(:email, :name)
        return optional('dc:creator', name) if !present?(email) && key == 'author'
        return unless present?(email)

        tag(key, present?(name) ? "#{email} (#{name})" : email)
      end

      def categories(record) = Array(record[:categories]).map { |name| tag('category', name) }

      def entry(item)
        parts = entry_header(item)
        parts << cdata('description', item[:summary]) if item.key?(:summary)
        parts << cdata('content:encoded', item[:content]) if item.key?(:content)
        parts << attachments(item)
        section('item', parts << episode(item[:itunes]))
      end

      def entry_header(item) = [identity(item), author(item, 'author'), categories(item)]

      def attachments(item) = Array(item[:enclosures]).map { |file| enclosure(file) }

      def identity(item)
        id = item[:id]
        guid = %(<guid isPermaLink="#{looks_like_http_url?(id)}">#{escape_xml(id)}</guid>)
        [tag('title', item[:title]), link('link', item[:link]), guid,
         optional('pubDate', to_rfc822(item[:publishedAt]))]
      end

      def enclosure(file)
        length = file[:length]
        length = 0 unless length.is_a?(Numeric) && length.finite?
        element('enclosure', url: file[:url], length:, type: file[:type] || 'application/octet-stream')
      end
    end
  end
end
