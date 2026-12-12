# frozen_string_literal: true

require_relative '../xml'

module Molecule
  module Feeds
    # Retain the requested format on schema errors.
    class FeedSerializeError < ArgumentError
      attr_reader :format

      def initialize(message, format)
        @format = format
        super(message)
      end
    end

    # Format-independent feed validation and escaping.
    module Utilities
      include Xml

      CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f]/
      SCHEMES = %w[http https mailto ftp tel].freeze

      def escape_xml(value) = super(value.to_s.gsub(CONTROLS, ''))
      def escape_attr(value) = escape_xml(value)
      def wrap_cdata(value) = super(value.to_s.gsub(CONTROLS, ''))

      def escape_url(value)
        url = value.to_s.strip
        scheme = url[/\A([a-z][a-z0-9+.-]*):/i, 1]
        return 'about:blank' if scheme && !SCHEMES.include?(scheme.downcase)

        escape_xml(url)
      end

      def looks_like_http_url?(value) = %r{\Ahttps?://}i.match?(value.to_s.strip)
      def indent(body, pad) = body.gsub(/^(?=.)/, ' ' * pad)
      def to_iso(value) = timestamp(value)&.iso8601(3)
      def to_rfc822(value) = timestamp(value)&.httpdate

      def to_hh_mm_ss(value)
        return unless value.is_a?(Numeric) && value.finite? && value >= 0

        h, rest = value.floor.divmod(3600)
        [h, *rest.divmod(60)].map { |part| part.to_s.rjust(2, '0') }.join(':')
      end

      def assert_feed_shape(feed, format)
        raise FeedSerializeError.new('feed must be an object', format) unless feed.is_a?(Hash)

        %i[title link].each do |key|
          raise FeedSerializeError.new("feed.#{key} is required", format) unless text?(feed[key])
        end
        validate_items(feed, format)
      end

      private

      def timestamp(value)
        return value.to_time.getutc if value.is_a?(Time) || value.is_a?(Date)

        parse_timestamp_string(value.strip) if value.is_a?(String)
      rescue ArgumentError
        nil
      end

      def parse_timestamp_string(trimmed)
        return unless /\d/.match?(trimmed)
        return Time.utc(*trimmed.split('-').map(&:to_i)) if /\A\d{4}-\d{2}-\d{2}\z/.match?(trimmed)

        Time.parse(trimmed).getutc
      end

      def text?(value) = value.is_a?(String) && !value.empty?

      def validate_items(feed, format)
        if format == 'rss-2.0' && !text?(feed[:description])
          raise FeedSerializeError.new('feed.description is required for RSS 2.0', format)
        end

        items = feed[:items]
        raise FeedSerializeError.new('feed.items must be an array', format) unless items.is_a?(Array)

        items.each_with_index { |item, i| validate_item(item, i, format) }
        nil
      end

      def validate_item(item, index, format)
        path = "feed.items[#{index}]"
        raise FeedSerializeError.new("#{path} must be an object", format) unless item.is_a?(Hash)
        raise FeedSerializeError.new("#{path}.id is required", format) unless text?(item[:id])
        raise FeedSerializeError.new("#{path}.title must be a string", format) unless item[:title].is_a?(String)
      end
    end

    # Shared writer for compact and indented XML documents.
    class Writer
      include Utilities

      def initialize(feed, options)
        @feed = feed
        @pretty = options[:pretty] != false
        @declaration = options[:xmlDeclaration] || Xml::DECLARATION
        @separator = @pretty ? "\n" : ''
      end

      private

      def section(name, parts, attrs = '')
        text = Array(parts).flatten.compact.join(@separator)
        inner = @pretty ? "\n#{indent(text, 2)}\n" : text
        "<#{name}#{attrs}>#{inner}</#{name}>"
      end

      def link(name, url)
        "<#{name}>#{escape_url(url)}</#{name}>" if present?(url)
      end
    end
  end
end
