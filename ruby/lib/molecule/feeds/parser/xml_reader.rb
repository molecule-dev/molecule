# frozen_string_literal: true

require 'nokogiri'
require_relative 'reader'
require_relative 'atom_entries'
require_relative 'xml_helpers'

module Molecule
  module Feeds
    # Read only direct children and keep namespace prefixes distinct.
    class XmlReader < Reader
      include AtomEntries
      include XmlHelpers

      def parse(body, format)
        raise FeedParseError.new('XML document types are disabled', format) if /<!DOCTYPE/i.match?(body)

        dispatch(parse_xml(body).root, format)
      rescue Nokogiri::XML::SyntaxError => e
        raise FeedParseError.new("XML parse error: #{e.message}", format)
      end

      private

      def dispatch(root, format)
        case format
        when 'rss-2.0' then rss(root_match?(root, 'rss') ? children(root, 'channel').first : nil)
        when 'atom-1.0' then atom(root_match?(root, 'feed') ? root : nil)
        when 'rdf-1.0' then rdf(root_match?(root, 'RDF', 'rdf:RDF') ? root : nil)
        else raise FeedParseError, "Unsupported feed format: #{format}"
        end
      end

      def children(node, name)
        return [] unless node

        node.element_children.select { |child| [child.namespace&.prefix, child.name].compact.join(':') == name }
      end

      def value(node)
        return unless node

        string(node.children.select { |n| n.text? || n.cdata? }.map(&:text).join)
      end

      def text(node, *keys)
        keys.each do |name|
          values = children(node, name).filter_map { |child| value(child) }
          return values.first unless values.empty?
        end
        nil
      end

      def attribute(node, key) = string(node&.[](key))

      def rss(channel)
        feed = { title: text(channel, 'title') || '', description: text(channel, 'description'),
                 link: text(channel, 'link'), language: text(channel, 'language'), format: 'rss-2.0',
                 author: text(channel, 'managingEditor', 'itunes:author'), **rss_metadata(channel) }
        { feed: feed.compact, items: children(channel, 'item').map { |node| rss_item(node) } }
      end

      def rss_metadata(channel)
        own = children(channel, 'atom:link').first || children(channel, 'atom10:link').first
        image = text(children(channel, 'image').first,
                     'url') || attribute(children(channel, 'itunes:image').first, 'href')
        date = to_iso(text(channel, 'lastBuildDate')) || to_iso(text(channel, 'pubDate'))
        { copyright: text(channel, 'copyright'), imageUrl: image, feedUrl: attribute(own, 'href'), updatedAt: date }
      end

      def rss_item(node)
        entry(title: text(node, 'title'), guid: text(node, 'guid'), link: text(node, 'link'),
              publishedAt: to_iso(text(node, 'pubDate')),
              updatedAt: to_iso(text(node, 'atom:updated', 'dc:date', 'updated')),
              summary: text(node, 'description'), content: text(node, 'content:encoded', 'content', 'xhtml:body'),
              author: text(node, 'dc:creator', 'itunes:author'), **rss_media(node))
      end

      def rss_media(node)
        categories = children(node, 'category').filter_map { |child| value(child) }
        categories.concat(children(node, 'itunes:category').filter_map { |child| attribute(child, 'text') })
        seconds = duration(text(node, 'itunes:duration'))
        { categories:, enclosures: children(node, 'enclosure').filter_map { |child| enclosure(child, 'url', seconds) } }
      end

      def duration(raw)
        return unless raw
        return raw.to_i if /\A\d+\z/.match?(raw)

        parts = raw.split(':', -1)
        return unless parts.size.between?(2, 3)

        total = parts.reduce(0) { |sum, part| (sum * 60) + strict_number(part) }
        (total % 1).zero? ? total.to_i : total
      rescue ArgumentError
        nil
      end

      def enclosure(node, field, duration = nil)
        url = attribute(node, field)
        return unless url

        length = parse_length(attribute(node, 'length'))
        title = attribute(node, 'title') if field == 'href'
        { url:, type: attribute(node, 'type'), length:, title:, durationSeconds: duration }.compact
      end

      def rdf(root)
        node = children(root, 'channel').first
        feed = { title: text(node, 'title') || '', link: text(node, 'link'), description: text(node, 'description'),
                 language: text(node, 'dc:language', 'language'), author: text(node, 'dc:creator', 'managingEditor'),
                 copyright: text(node, 'dc:rights', 'copyright'), format: 'rdf-1.0',
                 updatedAt: to_iso(text(node, 'dc:date', 'lastBuildDate')) }
        { feed: feed.compact, items: children(root, 'item').map { |item| rdf_item(item) } }
      end

      def rdf_item(node)
        tags = %w[dc:subject category].flat_map { |key| children(node, key).filter_map { |child| value(child) } }
        entry(title: text(node, 'title'), link: text(node, 'link'), author: text(node, 'dc:creator'), categories: tags,
              publishedAt: to_iso(text(node, 'dc:date', 'pubDate')), summary: text(node, 'description'),
              content: text(node, 'content:encoded'))
      end
    end
  end
end
