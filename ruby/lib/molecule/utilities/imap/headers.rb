# frozen_string_literal: true

module Molecule
  module Utilities
    module Imap
      # Lightweight RFC 822 header block parser matching @molecule/api-imap.
      module Headers
        HEADER_NAME_RE = /\A([!-9;-~]+):[\t ]?(.*)\z/

        module_function

        def parse_headers(raw)
          return {} if raw.nil? || raw.empty?

          raw_str = raw.is_a?(String) ? raw.dup : raw.pack('C*')
          text = raw_str.force_encoding('UTF-8').scrub
          unfolded = text.gsub(/\r?\n[\t ]+/, ' ')
          unfolded.split(/\r?\n/).each_with_object({}) { |line, out| store_header(line, out) }
        end

        def store_header(line, out)
          return if line.empty?

          match = HEADER_NAME_RE.match(line)
          return unless match

          name = match[1].downcase
          append_header_value(out, name, match[2])
        end

        def append_header_value(out, name, value)
          if !out.key?(name)
            out[name] = value
          elsif out[name].is_a?(Array)
            out[name] << value
          else
            out[name] = [out[name], value]
          end
        end
      end
    end
  end
end
