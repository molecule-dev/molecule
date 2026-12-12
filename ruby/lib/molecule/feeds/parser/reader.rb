# frozen_string_literal: true

module Molecule
  module Feeds
    # Fallback identifiers depend on the title and normalized publication timestamp.
    class Reader
      include Utilities

      def initialize(sanitize)
        @sanitize = sanitize
      end

      private

      def string(value)
        value.strip if value.is_a?(String) && !value.strip.empty?
      end

      def nonnegative(value)
        value if value.is_a?(Numeric) && value.finite? && value >= 0
      end

      def empty?(value) = value.nil? || value == '' || value == []

      def entry(title:, **fields)
        title ||= ''
        id = fields.delete(:guid) || fields[:link] || Digest::SHA1.hexdigest("#{title}\x01#{fields[:publishedAt]}")
        %i[summary content].each { |k| fields[k] = Parser.sanitize_html(fields[k]) } if @sanitize
        fields.delete_if { |_, v| empty?(v) }
        fields.merge(title:, id:)
      end
    end
  end
end
