# frozen_string_literal: true

require 'json'
require_relative 'process_runner'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # SQLite external-state provider (@molecule/api-project-archive-external-state-sqlite).
        class Sqlite
          KIND = 'sqlite'
          PART_PREFIX = 'database/sqlite/'

          attr_reader :kind

          def initialize(database_paths:, runner: ProcessRunner)
            @database_paths = database_paths
            @runner = runner
            @kind = KIND
          end

          def self.create_provider(database_paths:, runner: ProcessRunner)
            new(database_paths:, runner:)
          end

          def capture(input)
            inp = input.transform_keys(&:to_sym)
            paths = resolve_paths(inp[:projectId])
            assert_all_exist!(paths, inp[:projectId])
            parts = []
            records = []
            paths.each { |source_path| capture_one(source_path, inp[:workDir], parts, records) }
            { parts:, records: }
          end

          def restore(input)
            inp = input.transform_keys(&:to_sym)
            paths = resolve_paths(inp[:projectId]).to_set
            inp[:records].each { |raw| restore_one(raw.transform_keys(&:to_sym), inp, paths) }
            nil
          end

          private

          def resolve_paths(project_id)
            paths = @database_paths.call(project_id)
            unless paths.is_a?(Array) && paths.all? { |p| p.is_a?(String) && !p.empty? }
              raise "databasePaths(#{JSON.generate(project_id)}) must return an array of file paths; " \
                    "it returned #{ProcessRunner.js_type_tag(paths)}. Refusing to read that as " \
                    '"this project owns no database" — the caller destroys the project on a successful capture.'
            end
            paths.dup
          end

          def assert_all_exist!(paths, project_id)
            paths.each do |source_path|
              File.stat(source_path)
            rescue StandardError
              raise "databasePaths named #{source_path} for project #{project_id}, but there is no file there. " \
                    'Refusing to treat a missing configured database as an absent one.'
            end
          end

          def capture_one(source_path, work_dir, parts, records)
            dump_path = File.join(work_dir, "#{ProcessRunner.encode_uri_component(File.basename(source_path))}.sql")
            bytes = @runner.dump_to_file('sqlite3', ['--', source_path, '.dump'], dump_path)
            content = read_verified(source_path, dump_path, bytes)
            path = "#{PART_PREFIX}#{ProcessRunner.encode_uri_component(source_path)}.sql"
            parts << { path:, content:, kind: 'database', meta: { 'engine' => KIND, 'source' => source_path } }
            records << { kind: KIND, id: source_path, part: path }
          end

          def read_verified(source_path, dump_path, bytes)
            content = File.binread(dump_path)
            return content if content.bytesize == bytes

            raise "the dump of #{source_path} is #{content.bytesize} bytes on disk but #{bytes} were " \
                  'streamed. Refusing to archive a file that changed under us.'
          end

          def restore_one(rec, inp, paths)
            raise "the archive records database #{rec[:id]} with no dump to restore from" if rec[:part].to_s.empty?

            unless paths.include?(rec[:id])
              pid = JSON.generate(inp[:projectId])
              raise "the archive holds the database #{rec[:id]}, but databasePaths(#{pid}) " \
                    'does not name it. Refusing to report the project restored while one of its ' \
                    'databases has nowhere to go.'
            end
            @runner.restore_from_file('sqlite3', ['--', rec[:id]], inp[:partPath].call(rec[:part]))
          end
        end
      end
    end
  end
end
