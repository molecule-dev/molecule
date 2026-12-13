# frozen_string_literal: true

require 'digest'
require_relative 'rss/utilities'
require_relative 'parser/json_reader'
require_relative 'parser/xml_reader'

module Molecule
  module Feeds
    # Carry the detected format through parse errors when available.
    class FeedParseError < ArgumentError
      attr_reader :format

      def initialize(message, format = nil)
        @format = format
        super(message)
      end
    end

    # Normalize syndicated content. Consumers must still escape output for the destination context.
    module Parser
      def self.detect_feed_format(body, content_type = nil)
        trimmed = body.lstrip
        return 'json-feed' if content_type.to_s.downcase.include?('json') || trimmed.start_with?('{', '[')

        head = trimmed[0, 2048]
        return 'rss-2.0' if /<rss\b/i.match?(head)
        return 'atom-1.0' if /<feed\b/i.match?(head)

        'rdf-1.0' if /<(?:rdf:)?RDF\b/i.match?(head)
      end

      def self.parse_feed(body, options = {})
        raise FeedParseError, 'Feed body is empty' unless body.is_a?(String) && !body.strip.empty?

        format = resolve_format(body, options)
        sanitize = options.fetch(:sanitizeHtml) { options.fetch(:sanitize_html, true) } != false
        (format == 'json-feed' ? JsonReader : XmlReader).new(sanitize).parse(body, format)
      end

      def self.resolve_format(body, options)
        content_type = options.fetch(:contentType) { options[:content_type] }
        format = options[:format] || detect_feed_format(body, content_type)
        raise FeedParseError, 'Unable to detect feed format — pass options.format to override' unless format

        format
      end

      def self.sanitize_html(html)
        return if html.nil?

        result = html.gsub(%r{<(script|style)\b[^>]*>.*?</\1\s*>}im, '')
        result.gsub!(/<(?:script|style)\b[^>]*>/i, '')
        result.gsub!(%r{</(?:script|style)\s*>}i, '')
        result.gsub!(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, '')
        result.gsub(/(\s(?:href|src|xlink:href|action|formaction))\s*=\s*("|')\s*javascript:[^"']*\2/i, '\1=\2#\2')
      end
    end
  end
end
