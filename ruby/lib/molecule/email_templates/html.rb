# frozen_string_literal: true

require 'cgi/escape'

module Molecule
  module EmailTemplates
    # Inspect the untranslated positions of variables so one value cannot
    # change the quoting or element context used for a later variable.
    module Html
      CODE = %w[script style xmp iframe noembed noframes plaintext].freeze
      URL = %w[href src action formaction poster background cite longdesc usemap data srcset ping xlink:href].freeze
      TAG = %r{<\s*(/?)\s*([a-z][a-z0-9:-]*)(?:"[^"]*"|'[^']*'|[^>"'])*>}i
      QUOTED = %r{([^\s"'>/=]+)\s*=\s*(["'])(?:(?!\2).)*\z}m
      BARE = %r{([^\s"'>/=]+)\s*=\s*([^\s>]*)\z}
      CLOSED = /\A<(?:[^"'>]|"[^"]*"|'[^']*')*>/

      def self.write(value, before)
        opening = before.rindex('<')
        tag = before[opening..] if opening
        return attribute(tag, value) if tag && !CLOSED.match?(tag)

        closing, name = before.scan(TAG).last
        return '' if closing == '' && CODE.include?(name.downcase)

        escape(value)
      end

      def self.escape(value) = CGI.escapeHTML(value)

      def self.attribute(tag, value)
        quoted = QUOTED.match(tag)
        match = quoted || BARE.match(tag)
        return '' unless match

        start = quoted ? quoted.end(2) == tag.length : match[2].empty?
        value = '#' if start && blocked?(match[1], value)
        return escape(value) if quoted

        escape(value).gsub(/[[:space:]\x60=]/) { |char| "&##{char.ord};" }
      end

      def self.blocked?(name, value) = URL.include?(name.downcase) && unsafe?(value)

      def self.unsafe?(value)
        scheme = value.gsub(/[\x00- ]/, '')[/\A([a-z][a-z0-9+.-]*):/i, 1]
        scheme && !%w[https http mailto tel].include?(scheme.downcase)
      end
    end
  end
end
