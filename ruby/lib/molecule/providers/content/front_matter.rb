# frozen_string_literal: true

require 'json'
require 'psych'
require 'time'

module Molecule
  module Providers
    module Content
      # Validation error matching @molecule/api-content's ContentValidationError shape.
      class ValidationError < StandardError
        attr_reader :code, :path, :reason, :line

        def initialize(path, reason, line: nil)
          @code = 'CONTENT_VALIDATION'
          @path = path
          @reason = reason
          @line = line
          where = line ? "#{path}:#{line}" : path
          super("#{where}: #{reason}")
        end
      end

      # YAML 1.2 Core Schema scalar scanner preserving date/time strings as strings.
      class Yaml12Scanner < Psych::ScalarScanner
        NULL_RE = /\A(?:~|null|Null|NULL|)\z/
        TRUE_RE = /\A(?:true|True|TRUE)\z/
        FALSE_RE = /\A(?:false|False|FALSE)\z/
        INT_RE = /\A[-+]?[0-9]+\z/
        OCT_RE = /\A0o[0-7]+\z/
        HEX_RE = /\A0x[0-9a-fA-F]+\z/
        FLOAT_RE = /\A[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?\z/

        def tokenize(string)
          return nil if NULL_RE.match?(string)
          return true if TRUE_RE.match?(string)
          return false if FALSE_RE.match?(string)

          tokenize_number(string)
        end

        private

        def tokenize_number(string)
          return string.to_i if INT_RE.match?(string)
          return string[2..].to_i(8) if OCT_RE.match?(string)
          return string[2..].to_i(16) if HEX_RE.match?(string)
          return Float(string, exception: false) || string if FLOAT_RE.match?(string)

          string
        end
      end

      # Splits and parses YAML front matter and normalizes content dates.
      module FrontMatter
        FENCE = '---'
        ISO_DATE_RE = /\A(\d{4})-(\d{2})-(\d{2})\z/
        ISO_TIME_RE = /\A\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?\z/

        module_function

        def split(source, path)
          text = source.delete_prefix("\uFEFF")
          lines = text.split(/\r?\n/, -1)
          return { yaml: nil, body: text, body_line: 1 } unless lines[0]&.strip == FENCE

          end_idx = (1...lines.length).find { |idx| lines[idx].strip == FENCE }
          raise ValidationError.new(path, 'front matter opened with --- but never closed', line: 1) unless end_idx

          extract_sections(lines, end_idx)
        end

        def extract_sections(lines, end_idx)
          yaml = lines[1...end_idx].join("\n")
          body_start = end_idx + 1
          body_start += 1 if lines[body_start] == ''
          { yaml:, body: lines[body_start..].join("\n"), body_line: body_start + 1 }
        end

        def parse(yaml, path)
          return {} if yaml.strip.empty?

          value = safe_load_yaml12(yaml, path)
          return value if value.is_a?(Hash)

          raise ValidationError.new(path, 'front matter must be a YAML mapping (key: value lines)', line: 2)
        end

        def safe_load_yaml12(yaml, path)
          doc = Psych.parse(yaml)
          return nil unless doc

          loader = Psych::ClassLoader::Restricted.new([], [])
          Psych::Visitors::ToRuby.new(Yaml12Scanner.new(loader), loader).accept(doc)
        rescue Psych::SyntaxError => e
          raise syntax_error(path, e)
        end

        def syntax_error(path, error)
          line = error.line ? error.line + 1 : nil
          msg = (error.problem || error.message).to_s.lines.first&.strip
          ValidationError.new(path, "front matter is not valid YAML: #{msg}", line:)
        end

        def normalize_date(raw, path, field)
          return nil if raw.nil? || raw == ''

          parsed = parse_date_value(raw)
          raise ValidationError.new(path, "#{field} is not a date: #{JSON.generate(raw)}") unless parsed

          parsed.getutc.iso8601(3)
        end

        def parse_date_value(raw)
          return raw if raw.is_a?(Time)
          return Time.utc(raw.year, raw.month, raw.day) if raw.is_a?(Date)

          parse_date_string(raw.to_s)
        end

        def parse_date_string(str)
          if (match = ISO_DATE_RE.match(str))
            return Time.utc(match[1].to_i, match[2].to_i, match[3].to_i)
          end
          return Time.iso8601(str) if ISO_TIME_RE.match?(str)

          parse_rfc_date(str)
        rescue ArgumentError
          nil
        end

        def parse_rfc_date(str)
          return nil unless /[A-Za-z]{3}/.match?(str) && /\d{4}/.match?(str)

          Time.parse(str)
        rescue ArgumentError
          nil
        end
      end
    end
  end
end
