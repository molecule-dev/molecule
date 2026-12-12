# frozen_string_literal: true

require 'time'
require 'json'

module Molecule
  module Feeds
    # Emit separate lines to make the wire format deterministic across Ruby and npm.
    module Xml
      DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'
      ENTITIES = { '&' => '&amp;', '<' => '&lt;', '>' => '&gt;', '"' => '&quot;', "'" => '&apos;' }.freeze

      def escape_xml(value) = value.to_s.gsub(/[&<>"']/, ENTITIES)
      def wrap_cdata(value) = "<![CDATA[#{value.to_s.gsub(']]>', ']]]]><![CDATA[>')}]]>"

      def format_rfc822(value)
        time = value.is_a?(Time) || value.is_a?(Date) ? value.to_time : Time.parse(value.to_s)
        time.getutc.httpdate
      rescue ArgumentError
        raise RangeError, "formatRfc822: invalid date input #{JSON.generate(value)}"
      end

      private

      def present?(value) = !value.to_s.empty?
      def tag(key, value) = "<#{key}>#{escape_xml(value)}</#{key}>"
      def cdata(key, value) = "<#{key}>#{wrap_cdata(value)}</#{key}>"

      def optional(key, value)
        tag(key, value) if present?(value)
      end

      def element(name, **attributes)
        fields = attributes.map { |key, value| %(#{key}="#{escape_xml(value)}") }
        "<#{name} #{fields.join(' ')}/>"
      end
    end
  end
end
