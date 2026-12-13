# frozen_string_literal: true

require 'ipaddr'
require 'json'
require 'socket'
require 'uri'
require_relative '../../public_addresses'

module Molecule
  module Providers
    module DatabaseAlt
      # Target validation, read-only SQL sniff, and schema helpers for @molecule/api-database-remote.
      module RemoteCore
        MUTATING_VERBS = %w[
          INSERT UPDATE DELETE REPLACE MERGE TRUNCATE CREATE DROP ALTER RENAME
          GRANT REVOKE CALL EXEC EXECUTE COPY LOAD IMPORT ATTACH DETACH VACUUM
          REINDEX CLUSTER COMMENT LOCK NOTIFY
        ].freeze
        READ_VERBS = %w[SELECT WITH EXPLAIN SHOW DESCRIBE DESC PRAGMA VALUES TABLE].freeze
        PG_TLS = %w[disable prefer require verify-ca verify-full].freeze
        SCHEMES = {
          'postgresql' => %w[postgres: postgresql:],
          'mysql' => %w[mysql: mariadb:]
        }.freeze
        URL_RE = %r{\A([a-zA-Z][a-zA-Z0-9+.-]*:)//([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?\z}

        # Typed error with stable machine-readable code for @molecule/api-database-remote.
        class RemoteDbError < StandardError
          attr_reader :code

          def initialize(code, message)
            @code = code
            super(message)
          end
        end

        # Read-only SQL keyword classifier.
        module Keywords
          module_function

          def mutating?(sql)
            stripped = strip_leading(sql.to_s)
            return false if stripped.empty?

            match = /\A[A-Za-z_]+/.match(stripped)
            return false unless match

            verb = match[0].upcase
            return true if MUTATING_VERBS.include?(verb)

            !READ_VERBS.include?(verb)
          end
          alias is_mutating mutating?

          def strip_leading(sql)
            i = 0
            while i < sql.length
              nxt = skip_trivia(sql, i)
              return '' if nxt.nil?
              break if nxt == i

              i = nxt
            end
            sql[i..]
          end

          def skip_trivia(sql, idx)
            return idx + 1 if " \t\n\r".include?(sql[idx])
            return skip_line_comment(sql, idx) if sql[idx, 2] == '--'
            return skip_block_comment(sql, idx) if sql[idx, 2] == '/*'

            idx
          end

          def skip_line_comment(sql, idx)
            nl = sql.index("\n", idx + 2)
            nl ? nl + 1 : nil
          end

          def skip_block_comment(sql, idx)
            fin = sql.index('*/', idx + 2)
            fin ? fin + 2 : nil
          end
        end

        # Error message builders for URL and target validation.
        module TargetMessages
          module_function

          def invalid_error(msg) = RemoteDbError.new('invalid-config', msg)

          def refused_error
            RemoteDbError.new(
              'refused-target',
              'This database is at a private, loopback or link-local address, so it was not connected. ' \
              'Pass `allowPrivateNetworks: true` to connectRemote to reach databases inside your own network.'
            )
          end

          def bad_url_msg
            'connection.url must be a URL that names one server, such as postgresql://user:password@host:5432/database.'
          end

          def pg_socket_note
            'The Postgres driver opens a socket on this machine for a "socket://" URL, so no other scheme is accepted.'
          end

          def multi_host_msg
            'connection.url names several servers. This utility connects to one, so use a URL with a single server.'
          end

          def no_host_msg
            'connection.url must name a server host. A path or a Unix socket is not accepted.'
          end

          def sqlite_no_roots_msg
            'SQLite files are refused until the app names the directories they may live in. ' \
              'Pass `sqliteRoots` to connectRemote.'
          end

          def disallowed_setting_msg(key, engine)
            kept = engine == 'postgresql' ? 'Only sslmode is kept.' : 'Only ssl is kept.'
            "connection.url carries a setting this utility does not pass to the driver: \"#{key}\". " \
              "#{kept} Put anything else in the database user's own settings."
          end
        end

        # Parses and validates PostgreSQL/MySQL server URLs and query parameters.
        module UrlParser
          module_function

          def parse_server_url(url, engine)
            match = URL_RE.match(url.to_s)
            raise TargetMessages.invalid_error(TargetMessages.bad_url_msg) unless match

            protocol = match[1].downcase
            validate_scheme!(protocol, engine)
            split_authority(protocol, match[2], match[3], match[4])
          end

          def validate_scheme!(protocol, engine)
            allowed = SCHEMES.fetch(engine)
            return if allowed.include?(protocol)

            shown = allowed.map { |s| %("#{s}//") }.join(' or ')
            extra = engine == 'postgresql' ? TargetMessages.pg_socket_note : 'No other scheme is accepted.'
            raise TargetMessages.invalid_error("connection.url must start with #{shown}. #{extra}")
          end

          def split_authority(protocol, authority, path, query)
            userinfo, hostport = authority.include?('@') ? authority.split('@', 2) : [nil, authority]
            host, port = split_hostport(hostport)
            { protocol:, userinfo:, host:, port:, path:, query: }
          end

          def split_hostport(hostport)
            if hostport.start_with?('[')
              match = /\A(\[[^\]]+\])(?::(\d*))?\z/.match(hostport)
              raise TargetMessages.invalid_error(TargetMessages.bad_url_msg) unless match

              [match[1], match[2]]
            else
              host, port = hostport.split(':', 2)
              raise TargetMessages.invalid_error(TargetMessages.bad_url_msg) if port && !/\A\d*\z/.match?(port)

              [host.to_s, port]
            end
          end

          def validate_host(raw_host)
            host = decode_host(raw_host.sub(/\A\[|\]\z/, ''))
            raise TargetMessages.invalid_error(TargetMessages.multi_host_msg) if host.include?(',')
            raise TargetMessages.invalid_error(TargetMessages.no_host_msg) if invalid_host_chars?(host)

            host
          end

          def invalid_host_chars?(host) = host.empty? || host.include?('/') || host.include?('\\')

          def decode_host(str)
            URI::DEFAULT_PARSER.unescape(str)
          rescue ArgumentError
            raise TargetMessages.invalid_error('connection.url must name a server host.')
          end

          def filter_query_params(query, engine, host)
            return [[], nil] if query.nil? || query.empty?

            state = { settings: [], seen: Set.new, ssl: nil }
            URI.decode_www_form(query).each { |key, value| apply_query_param(state, key, value, engine, host) }
            [state[:settings], state[:ssl]]
          end

          def apply_query_param(state, key, value, engine, host)
            unless state[:seen].add?(key)
              raise TargetMessages.invalid_error(%(connection.url carries "#{key}" more than once.))
            end

            kept = kept_setting(key, value, engine, host)
            raise TargetMessages.invalid_error(TargetMessages.disallowed_setting_msg(key, engine)) if kept.empty?

            state[:ssl] = kept[:ssl] if kept[:ssl]
            state[:settings] << kept[:setting] if kept[:setting]
          end

          def kept_setting(key, value, engine, host)
            return pg_tls_setting(key, value, host) if engine == 'postgresql'
            return mysql_tls_setting(key, value) if engine == 'mysql'

            {}
          end

          def pg_tls_setting(key, value, host)
            return {} unless key == 'sslmode' && PG_TLS.include?(value)

            value == 'verify-full' ? { ssl: { rejectUnauthorized: true, servername: host } } : { setting: [key, value] }
          end

          def mysql_tls_setting(key, value)
            return {} unless key == 'ssl' && (%w[true false].include?(value) || json_object?(value))

            { setting: [key, value] }
          end

          def json_object?(value)
            return false unless value.start_with?('{')

            JSON.parse(value).is_a?(Hash)
          rescue JSON::ParserError
            false
          end
        end

        # URL validation, SSRF IP pinning, SQLite root containment, and schema row aggregation.
        module Target
          extend PublicAddresses

          module_function

          def server_target(url, engine, allow_private_networks: false, resolve: nil)
            parts = UrlParser.parse_server_url(url, engine.to_s)
            host = UrlParser.validate_host(parts[:host])
            settings, ssl = UrlParser.filter_query_params(parts[:query], engine.to_s, host)
            address = allow_private_networks ? nil : resolve_public(host, resolve)
            conn = rebuild_url(parts, address, settings)
            ssl ? { connectionString: conn, ssl: } : { connectionString: conn }
          end

          def sqlite_file_within(url, roots)
            return url if url == ':memory:'
            raise TargetMessages.invalid_error(TargetMessages.sqlite_no_roots_msg) if roots.nil? || roots.empty?

            file = real_path(File.expand_path(url))
            return file if within_any_root?(file, roots)

            raise TargetMessages.invalid_error('The SQLite file is outside the directories named in `sqliteRoots`.')
          end

          def within_any_root?(file, roots)
            roots.any? do |root|
              base = real_path(File.expand_path(root))
              file == base || file.start_with?("#{base}#{File::SEPARATOR}")
            end
          end

          def parse_mysql_database(uri)
            match = URL_RE.match(uri.to_s)
            return '' unless match

            path = match[3].to_s.sub(%r{\A/}, '')
            path.empty? ? '' : URI.decode_www_form_component(path)
          rescue ArgumentError
            ''
          end

          def quote_identifier(name) = %("#{name.to_s.gsub('"', '""')}")

          def collect_indexes(rows)
            map = {}
            rows.each do |row|
              r = row.transform_keys(&:to_sym)
              entry = (map[r[:index_name]] ||= { name: r[:index_name], columns: [], unique: r[:is_unique] })
              entry[:columns] << r[:column_name]
            end
            map.values
          end

          def collect_foreign_keys(rows)
            map = {}
            rows.each do |row|
              r = row.transform_keys(&:to_sym)
              entry = (map[r[:constraint_name]] ||= new_fk_entry(r))
              entry[:columns] << r[:column_name]
              entry[:referencedColumns] << r[:foreign_column]
            end
            map.values
          end

          def new_fk_entry(row)
            { name: row[:constraint_name], columns: [], referencedSchema: row[:foreign_schema],
              referencedTable: row[:foreign_table], referencedColumns: [] }
          end

          def resolve_public(host, resolver)
            addresses = lookup_addresses(host, resolver)
            raise TargetMessages.refused_error if addresses.empty? || !dialable?(addresses)

            addresses.first
          end

          def lookup_addresses(host, resolver)
            ip = parse_ip_literal(host)
            return [ip] if ip

            (resolver ? resolver.call(host) : system_resolve(host)).map { |a| a.transform_keys(&:to_sym) }
          rescue StandardError => e
            raise RemoteDbError.new('connection-failed', "Could not resolve #{host}: #{e.message}")
          end

          def parse_ip_literal(host)
            addr = IPAddr.new(host) if /\A[\da-f:.]+\z/i.match?(host)
            { address: host, family: addr.ipv6? ? 6 : 4 } if addr
          rescue IPAddr::InvalidAddressError
            nil
          end

          def system_resolve(host)
            Addrinfo.getaddrinfo(host, nil, nil, :STREAM).map do |entry|
              { address: entry.ip_address, family: entry.ipv6? ? 6 : 4 }
            end
          end

          def rebuild_url(parts, address, settings)
            host = format_target_host(parts[:host], address)
            auth = parts[:userinfo] ? "#{parts[:userinfo]}@" : ''
            port = parts[:port] && !parts[:port].empty? ? ":#{parts[:port]}" : ''
            qs = settings.empty? ? '' : "?#{URI.encode_www_form(settings)}"
            "#{parts[:protocol]}//#{auth}#{host}#{port}#{parts[:path]}#{qs}"
          end

          def format_target_host(raw_host, address)
            return raw_host unless address

            address[:family] == 6 ? "[#{address[:address]}]" : address[:address]
          end

          def real_path(file)
            File.realpath(file)
          rescue Errno::ENOENT, Errno::ENOTDIR
            parent = File.dirname(file)
            file == parent ? file : File.join(real_path(parent), File.basename(file))
          end
        end
      end
    end
  end
end
