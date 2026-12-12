# frozen_string_literal: true

require 'nokogiri'

module Molecule
  module Feeds
    # Strict XML parsing with unbound-prefix recovery and numeric coercion helpers.
    module XmlHelpers
      NUMBER_RE = /\A[+-]?(?:\d+(?:\.\d+)?|\.\d+)\z/

      private

      def parse_xml(body)
        Nokogiri::XML(body) { |config| config.strict.nonet }
      rescue Nokogiri::XML::SyntaxError
        doc = Nokogiri::XML(body) { |config| config.nonet.recover }
        raise unless doc.errors.any? && doc.errors.all? { |err| err.code == 201 }

        reparse_with_namespaces(body, doc.errors)
      end

      def reparse_with_namespaces(body, errors)
        prefixes = errors.filter_map { |err| err.message[/Namespace prefix (\w+) /, 1] }.uniq
        decls = prefixes.map { |prefix| %( xmlns:#{prefix}="urn:molecule:#{prefix}") }.join
        patched = body.sub(%r{<([A-Za-z_][\w:.-]*)(?=[\s/>])}, "<\\1#{decls}")
        Nokogiri::XML(patched) { |config| config.strict.nonet }
      end

      def root_match?(root, *names)
        return false unless root

        full = [root.namespace&.prefix, root.name].compact.join(':')
        names.include?(full) || names.include?(root.name)
      end

      def strict_number(part)
        trimmed = part.strip
        return 0 if trimmed.empty?
        raise ArgumentError unless NUMBER_RE.match?(trimmed)

        Float(trimmed)
      end

      def parse_length(raw)
        return nil unless raw && NUMBER_RE.match?(raw)

        num = nonnegative(Float(raw, exception: false))
        num && (num % 1).zero? ? num.to_i : num
      end
    end
  end
end
