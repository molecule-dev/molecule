# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Analysis
        module Support
          # Secret-redaction and shell-quoting fallbacks matching utilities.ts.
          module Redaction
            SECRET_KEYWORDS = [
              'SECRET', 'PASSWORD', 'PASSWD', 'PWD', 'TOKEN', 'API_KEY', 'APIKEY', 'PRIVATE_KEY',
              'DATABASE_URL', 'REDIS_URL', 'AUTH(?!OR(?!IZ))', 'CREDENTIAL', 'ACCESS_KEY',
              'SIGNING_KEY', 'ENCRYPTION_KEY', 'CONNECTION_STRING', 'SERVICE_ACCOUNT', 'DSN',
              'SMTP_PASS', '_KEY'
            ].join('|')

            SECRET_KEY_PATTERN = /^(.*(?:#{SECRET_KEYWORDS})[A-Za-z0-9_]*)=(?![{<])(.+)$/i

            SECRET_JSON_DQ = %r{
              ((?<![\w@/.-])['"]?(?:\w*(?:#{SECRET_KEYWORDS})\w*)['"]?\s*[:=]\s*)
              "(?:[^"\\\n]|\\.)*(?:"|(?=\n)|\z)
            }ix

            SECRET_JSON_SQ = %r{
              ((?<![\w@/.-])['"]?(?:\w*(?:#{SECRET_KEYWORDS})\w*)['"]?\s*[:=]\s*)
              '(?:[^'\\\n]|\\.)*(?:'|(?=\n)|\z)
            }ix

            NON_SECRET_VALUES = %w[
              current-password new-password one-time-code webauthn password username
            ].to_set.freeze

            SEMVER_RE = /\A[\^~]?\d+\.\d+\.\d+(?:[-+][\w.-]+)?\z/

            module_function

            def shell_quote(str)
              raise TypeError, "shellQuote expected a string, received #{str.class}" unless str.is_a?(String)

              "'#{str.gsub("'", "'\\\\''")}'"
            end

            def redact_secrets(str)
              text = str.to_s.gsub(SECRET_KEY_PATTERN, '\1=[REDACTED]')
              text = replace_json_secrets(text, SECRET_JSON_DQ, '"')
              replace_json_secrets(text, SECRET_JSON_SQ, "'")
            end

            def replace_json_secrets(text, pattern, quote)
              text.gsub(pattern) do |match|
                md = Regexp.last_match
                json_secret_replacement(match, md[1], md.begin(0), text, quote)
              end
            end

            def json_secret_replacement(match, prefix, offset, whole, quote)
              inner = match[prefix.length..][1...-1].to_s
              return match if preserved_json_value?(whole, offset, match.length, inner)

              "#{prefix}#{quote}[REDACTED]#{quote}"
            end

            def preserved_json_value?(whole, offset, length, inner)
              return true if /\A\s*\|/.match?(whole[(offset + length)..].to_s)
              return true if /\btype\s+\z/.match?(whole[[0, offset - 16].max...offset].to_s)
              return true if SEMVER_RE.match?(inner)

              inner.empty? || NON_SECRET_VALUES.include?(inner.downcase)
            end

            def matching_excluded_titles(heading, excluded)
              haystack = normalize_title(heading)
              return [] if haystack.empty?

              Array(excluded).select do |title|
                needle = normalize_title(title)
                !needle.empty? && haystack.include?(needle)
              end
            end

            def normalize_title(value)
              value.to_s.gsub(/\s+/, ' ').strip.downcase
            end
          end
        end
      end
    end
  end
end
