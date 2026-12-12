# frozen_string_literal: true

require 'fileutils'
require 'json'
require_relative 'process_runner'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # DuckDB external-state provider (@molecule/api-project-archive-external-state-duckdb).
        class Duckdb
          KIND = 'duckdb'
          PART_PREFIX = 'database/duckdb/'
          WAL_SUFFIX = '.wal'

          attr_reader :kind

          def initialize(database_paths:)
            @database_paths = database_paths
            @kind = KIND
          end

          def capture(input)
            inp = input.transform_keys(&:to_sym)
            paths = resolve_paths(inp[:projectId])
            assert_all_exist!(paths, inp[:projectId])
            parts = []
            records = []
            paths.each { |source_path| capture_one(source_path, parts, records) }
            { parts:, records: }
          end

          def restore(input)
            inp = input.transform_keys(&:to_sym)
            paths = resolve_paths(inp[:projectId]).to_set
            expected_wal = paths.to_set { |p| "#{p}#{WAL_SUFFIX}" }
            inp[:records].each { |raw| restore_one(raw.transform_keys(&:to_sym), inp, paths, expected_wal) }
            nil
          end

          def self.create_provider(database_paths:) = new(database_paths:)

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

          def part_path_for(source_path) = "#{PART_PREFIX}#{ProcessRunner.encode_uri_component(source_path)}"

          def capture_one(source_path, parts, records)
            append_file(source_path, File.binread(source_path), parts, records)
            wal_path = "#{source_path}#{WAL_SUFFIX}"
            append_file(wal_path, File.binread(wal_path), parts, records) if File.exist?(wal_path)
          end

          def append_file(source_path, content, parts, records)
            path = part_path_for(source_path)
            parts << { path:, content:, kind: 'database', meta: { 'engine' => KIND, 'source' => source_path } }
            records << { kind: KIND, id: source_path, part: path }
          end

          def restore_one(rec, inp, paths, expected_wal)
            assert_restore_target!(rec, inp[:projectId], paths, expected_wal)
            content = File.binread(inp[:partPath].call(rec[:part]))
            FileUtils.mkdir_p(File.dirname(rec[:id]))
            File.binwrite(rec[:id], content)
          end

          def assert_restore_target!(rec, project_id, paths, expected_wal)
            raise "the archive records database #{rec[:id]} with no copy to restore from" if rec[:part].to_s.empty?
            return if paths.include?(rec[:id]) || expected_wal.include?(rec[:id])

            raise "the archive holds the database #{rec[:id]}, but databasePaths(#{JSON.generate(project_id)}) " \
                  'does not name it. Refusing to report the project restored while one of its ' \
                  'databases has nowhere to go.'
          end
        end
      end
    end
  end
end
