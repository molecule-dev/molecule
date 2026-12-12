# frozen_string_literal: true

require 'uri'

module Molecule
  module Providers
    module Sql
      # PostgreSQL TLS defaults matching @molecule/api-database-postgresql ssl.ts.
      module Ssl
        LOCAL_HOSTS = %w[localhost 127.0.0.1 ::1].freeze

        module_function

        def local_url?(url)
          return true if url.to_s.empty?

          host = URI(url).hostname&.downcase
          LOCAL_HOSTS.include?(host) || host.to_s.end_with?('.local')
        rescue URI::InvalidURIError
          false
        end

        def derive_ssl(url, ssl: nil, env: ENV)
          return ssl unless ssl.nil?
          return false if local_url?(url)

          query = parse_query(url)
          return false if query['sslmode'] == 'disable'
          return { rejectUnauthorized: false } if no_verify?(query, env)

          ca = read_ca(env)
          ca ? { rejectUnauthorized: true, ca: } : { rejectUnauthorized: true }
        end

        def parse_query(url)
          URI.decode_www_form(URI(url).query.to_s).to_h
        rescue URI::InvalidURIError, ArgumentError
          {}
        end

        def no_verify?(query, env)
          query['sslmode'] == 'no-verify' || env['DATABASE_SSL_REJECT_UNAUTHORIZED'] == 'false'
        end

        def read_ca(env)
          path = env['PGSSLROOTCERT']
          File.read(path) if path && File.file?(path)
        end
      end
    end
  end
end
