# frozen_string_literal: true

require 'json'
require 'uri'
require_relative 'process_runner'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # PostgreSQL external-state provider (@molecule/api-project-archive-external-state-postgresql).
        class Postgresql
          KIND = 'postgresql'
          PART_PREFIX = 'database/postgresql/'
          DUMP_FLAGS = %w[--format=custom --no-owner --no-privileges --].freeze
          RESTORE_FLAGS = %w[--clean --if-exists --no-owner --no-privileges --dbname].freeze

          attr_reader :kind

          def initialize(database_urls:, runner: ProcessRunner)
            @database_urls = database_urls
            @runner = runner
            @kind = KIND
          end

          def self.parse_connection(url)
            uri = URI.parse(url.to_s)
            raise 'a PostgreSQL connection URL could not be parsed' unless uri.scheme && uri.host

            database = URI::DEFAULT_PARSER.unescape(uri.path.to_s.sub(%r{\A/}, ''))
            raise 'a PostgreSQL connection URL names no database' if database.empty?

            { database:, env: build_libpq_env(uri, database) }
          rescue URI::InvalidURIError
            raise 'a PostgreSQL connection URL could not be parsed'
          end

          def self.build_libpq_env(uri, database)
            env = { 'PGDATABASE' => database }
            { 'PGHOST' => uri.host, 'PGUSER' => uri.user, 'PGPASSWORD' => uri.password }.each do |key, val|
              env[key] = URI::DEFAULT_PARSER.unescape(val) unless val.to_s.empty?
            end
            env['PGPORT'] = uri.port.to_s if uri.port
            env
          end

          def self.create_provider(database_urls:, runner: ProcessRunner)
            new(database_urls:, runner:)
          end

          def capture(input)
            inp = input.transform_keys(&:to_sym)
            urls = resolve_urls(inp[:projectId])
            parts = []
            records = []
            urls.each { |url| capture_one(url, inp[:workDir], parts, records) }
            { parts:, records: }
          end

          def restore(input)
            inp = input.transform_keys(&:to_sym)
            by_db = resolve_urls(inp[:projectId]).to_h { |url| [self.class.parse_connection(url)[:database], url] }
            inp[:records].each { |raw| restore_one(raw.transform_keys(&:to_sym), inp, by_db) }
            nil
          end

          private

          def resolve_urls(project_id)
            urls = @database_urls.call(project_id)
            unless urls.is_a?(Array) && urls.all? { |u| u.is_a?(String) && !u.empty? }
              raise "databaseUrls(#{JSON.generate(project_id)}) must return an array of connection URLs; " \
                    "it returned #{ProcessRunner.js_type_tag(urls)}. Refusing to read that as " \
                    '"this project owns no database" — the caller destroys the project on a successful capture.'
            end
            urls.dup
          end

          def capture_one(url, work_dir, parts, records)
            conn = self.class.parse_connection(url)
            db = conn[:database]
            dump_path = File.join(work_dir, "#{ProcessRunner.encode_uri_component(db)}.dump")
            bytes = @runner.dump_to_file('pg_dump', [*DUMP_FLAGS, db], dump_path, conn[:env])
            content = read_verified(db, dump_path, bytes)
            path = "#{PART_PREFIX}#{ProcessRunner.encode_uri_component(db)}.dump"
            parts << { path:, content:, kind: 'database', meta: { 'engine' => KIND, 'database' => db } }
            records << { kind: KIND, id: db, part: path }
          end

          def read_verified(db, dump_path, bytes)
            content = File.binread(dump_path)
            return content if content.bytesize == bytes

            raise "the dump of #{db} is #{content.bytesize} bytes on disk but #{bytes} were " \
                  'streamed. Refusing to archive a file that changed under us.'
          end

          def restore_one(rec, inp, by_db)
            url = resolve_restore_url!(rec, inp[:projectId], by_db)
            conn = self.class.parse_connection(url)
            @runner.restore_from_file('pg_restore', [*RESTORE_FLAGS, conn[:database]],
                                      inp[:partPath].call(rec[:part]), conn[:env])
          end

          def resolve_restore_url!(rec, project_id, by_db)
            raise "the archive records database #{rec[:id]} with no dump to restore from" if rec[:part].to_s.empty?

            url = by_db[rec[:id]]
            return url if url

            raise "the archive holds database #{rec[:id]}, but databaseUrls(#{JSON.generate(project_id)}) " \
                  'does not name it. Refusing to report the project restored while one of its ' \
                  'databases has nowhere to go.'
          end
        end
      end
    end
  end
end
