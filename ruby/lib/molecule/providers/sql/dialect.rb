# frozen_string_literal: true

module Molecule
  module Providers
    module Sql
      # Preserve comments and quoted spans when translating PostgreSQL-flavoured SQL.
      module Dialect
        PROTECTED = %r{--[^\n]*|/\*.*?(?:\*/|\z)|(?<![\w$])E'(?:\\.|''|[^'\\])*(?:'|\z)|
                       '(?:''|[^'])*(?:'|\z)|"(?:""|[^"])*(?:"|\z)|\x60(?:\x60\x60|[^\x60])*(?:\x60|\z)|
                       \[(?!\])[^\]]*(?:\]|\z)|(?<![\w$])(\$(?:[a-z_]\w*)?\$).*?(?:\1|\z)}imx
        CAST = /::\s*(?:[a-z_][\w$]*\.)*[a-z_][\w$]*(?:\s+(?:precision|varying)\b)?
                (?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s+(?:with|without)\s+time\s+zone\b)?(?:\s*\[\])*/ix
        NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))"
        PLACEHOLDER = /(?<![[:alnum:]_$])\$(\d+)/

        def self.rewrite(text)
          output = +''
          offset = 0
          text.scan(PROTECTED) do
            match = Regexp.last_match
            output << yield(text[offset...match.begin(0)]) << match[0]
            offset = match.end(0)
          end
          output << yield(text[offset..])
        end

        def self.sqlite_ddl(sql)
          rewrite(sql) do |code|
            code.gsub(/DEFAULT\s+gen_random_uuid\(\)/i, 'DEFAULT (lower(hex(randomblob(16))))')
                .gsub(/\bnow\(\)/i, NOW)
                .gsub(/DEFAULT\s+current_timestamp\b/i, "DEFAULT #{NOW}")
                .gsub(CAST, '').gsub(/\s+USING\s+(gin|btree|hash|gist)\b/i, '')
                .gsub(/\bADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\b/i, 'ADD COLUMN')
                .gsub(/\bDROP\s+COLUMN\s+IF\s+EXISTS\b/i, 'DROP COLUMN')
          end
        end

        def self.convert(text, values, mysql: false)
          named = []
          positional = false
          converted = rewrite(text) do |code|
            positional ||= code.include?('?')
            replace(code, named)
          end
          return [text, positional ? values : []] if named.empty?

          numbered(text, values, converted, named, { positional:, mysql: })
        end

        def self.replace(code, named)
          code.gsub(PLACEHOLDER) do
            named << Regexp.last_match(1).to_i
            '?'
          end
        end

        def self.numbered(text, values, converted, named, options)
          if options[:positional]
            kind = options[:mysql] ? 'SQL statement' : 'statement.'
            raise ArgumentError, "Use either $N or ? placeholders in one #{kind}"
          end
          return [converted, []] if values.empty? && !options[:mysql]

          validate(text, named, values.size)
          [converted, named.map { |i| values.fetch(i - 1) }]
        end

        def self.validate(text, named, size)
          missing = named.grep_v(1..size).uniq.sort
          prefix = "bind message supplies #{size} parameters, but "
          raise ArgumentError, "#{prefix}#{unbound(missing)} SQL: #{text}" unless missing.empty?
          return if size <= named.max

          unused = ((named.max + 1)..size).map { |i| "value #{i}" }
          suffix = "#{unused.join(', ')} #{unused.size == 1 ? 'has' : 'have'} no $N placeholder."
          raise ArgumentError, "#{prefix}the statement requires only #{named.max} — #{suffix} SQL: #{text}"
        end

        def self.unbound(missing)
          list = missing.map { |i| "$#{i}" }.join(', ')
          reason = missing.first.zero? ? 'placeholders are $1-based' : 'every $N placeholder needs a matching value'
          "the SQL names #{list} with no value — #{reason}."
        end
      end
    end
  end
end
