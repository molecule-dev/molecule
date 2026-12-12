# frozen_string_literal: true

require 'json'
require 'uri'
require_relative 'process_runner'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # MySQL external-state provider (@molecule/api-project-archive-external-state-mysql).
        class Mysql
          KIND = 'mysql'
          PART_PREFIX = 'database/mysql/'
          DUMP_FLAGS = %w[--single-transaction --routines --triggers --events --no-tablespaces --].freeze

          attr_reader :kind

          def initialize(database_urls:, runner: ProcessRunner)
            @database_urls = database_urls
            @runner = runner
            @kind = KIND
          end

          def self.parse_connection(url)
            uri = URI.parse(url.to_s)
            raise 'a MySQL connection URL could not be parsed' unless uri.scheme && uri.host

            database = URI::DEFAULT_PARSER.unescape(uri.path.to_s.sub(%r{\A/}, ''))
            raise 'a MySQL connection URL names no database' if database.empty?

            { database:, args: build_cli_args(uri), env: build_cli_env(uri) }
          rescue URI::InvalidURIError
            raise 'a MySQL connection URL could not be parsed'
          end

          def self.build_cli_args(uri)
            args = []
            args << "--host=#{URI::DEFAULT_PARSER.unescape(uri.host)}" unless uri.host.to_s.empty?
            args << "--port=#{uri.port}" if uri.port
            args << "--user=#{URI::DEFAULT_PARSER.unescape(uri.user)}" unless uri.user.to_s.empty?
            args
          end

          def self.build_cli_env(uri)
            uri.password.to_s.empty? ? {} : { 'MYSQL_PWD' => URI::DEFAULT_PARSER.unescape(uri.password) }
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
            dump_path = File.join(work_dir, "#{ProcessRunner.encode_uri_component(db)}.sql")
            bytes = @runner.dump_to_file('mysqldump', [*conn[:args], *DUMP_FLAGS, db], dump_path, conn[:env])
            content = read_verified(db, dump_path, bytes)
            path = "#{PART_PREFIX}#{ProcessRunner.encode_uri_component(db)}.sql"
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
            @runner.restore_from_file('mysql', [*conn[:args], '--', conn[:database]],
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
