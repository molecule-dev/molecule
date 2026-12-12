# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'tmpdir'
require_relative 'process_runner'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # Validation, export walking, and token resolution helpers for MotherDuck external-state.
        module MotherduckValidation
          DEFAULT_TOKEN_ENV = 'MOTHERDUCK_TOKEN'
          TOKEN_HELP_URL = 'https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/' \
                           'authenticating-to-motherduck'
          BAD_DB_NAME_RE = %r{[:/\\?#]}
          DRIVE_RE = /\A[a-zA-Z]:/

          private

          def resolve_databases(project_id)
            names = @databases.call(project_id)
            raise invalid_dbs_error(project_id, names) unless string_array?(names)

            normalize_database_names(names)
          end

          def string_array?(names)
            names.is_a?(Array) && names.all? { |n| n.is_a?(String) && !n.empty? }
          end

          def normalize_database_names(names)
            normalized = names.map { |n| n.sub(/\Amd:/i, '') }
            raise 'Invalid MotherDuck database name.' if normalized.any? { |n| invalid_db_name?(n) }
            raise 'The MotherDuck database list has duplicate names.' unless normalized.uniq.length == normalized.length

            normalized
          end

          def invalid_db_name?(name)
            name.empty? || name != name.strip || BAD_DB_NAME_RE.match?(name) ||
              name.include?("\0") || %w[. ..].include?(name)
          end

          def invalid_dbs_error(project_id, names)
            "databases(#{JSON.generate(project_id)}) must return an array of database names; " \
              "it returned #{ProcessRunner.js_type_tag(names)}. Refusing to read that as " \
              '"this project owns no database" — the caller destroys the project on a successful capture.'
          end

          def resolve_token
            return @token if @token && !@token.empty?

            val = ENV.fetch(@token_env, nil)
            return val if val && !val.empty?

            raise "#{@token_env} is not set — a MotherDuck capture/export cannot run. " \
                  "Create a token at #{TOKEN_HELP_URL} (UI: Settings → \"+ Create token\") " \
                  'and pass it or set the env var.'
          end

          def assert_archive_file!(path)
            return if valid_archive_string?(path) && valid_archive_segments?(path)

            raise 'Archive paths must be canonical relative POSIX file paths.'
          end

          def valid_archive_string?(path)
            path.is_a?(String) && !path.empty? && !path.include?("\0") &&
              !path.include?('\\') && !DRIVE_RE.match?(path)
          end

          def valid_archive_segments?(path)
            path.split('/', -1).none? { |seg| seg.empty? || %w[. ..].include?(seg) || seg != seg.strip }
          end

          def assert_export_scripts!(files)
            set = files.to_set
            return if set.include?('schema.sql') && set.include?('load.sql')

            raise 'The MotherDuck export is missing its schema or load script.'
          end

          def files_under(dir)
            Dir.children(dir).sort.each_with_object([]) do |entry, out|
              collect_tree_entry(File.join(dir, entry), entry, out)
            end
          end

          def collect_tree_entry(full, entry, out)
            raise 'The MotherDuck export contains a symbolic link.' if File.symlink?(full)

            if File.directory?(full)
              files_under(full).each { |nested| out << "#{entry}/#{nested}" }
            elsif File.file?(full)
              out << entry
            end
          end
        end

        # Restore planning, staging, and IMPORT DATABASE helpers for MotherDuck external-state.
        module MotherduckRestore
          private

          def group_restore_records(inp, dbs)
            grouped = {}
            inp[:records].each { |raw| add_restore_record(raw.transform_keys(&:to_sym), inp, dbs, grouped) }
            grouped.each_value { |files| assert_export_scripts!(files.keys) }
            grouped
          end

          def add_restore_record(rec, inp, dbs, grouped)
            db = extract_record_database!(rec, inp[:projectId], dbs)
            file = validate_record_file!(rec, db)
            source = resolve_source_file!(inp[:partPath], rec[:part])
            bucket = (grouped[db] ||= {})
            raise 'The MotherDuck restore contains a duplicate file.' if bucket.key?(file)

            bucket[file] = source
          end

          def extract_record_database!(rec, project_id, dbs)
            db = (rec[:detail] || {}).transform_keys(&:to_sym)[:database]
            return db if record_matches_db?(rec, db, dbs)

            label = db.to_s.empty? ? '(unnamed)' : db
            raise "the archive holds the MotherDuck database #{label}, but " \
                  "databases(#{JSON.generate(project_id)}) does not name it. Refusing to report the project " \
                  'restored while one of its databases has nowhere to go.'
          end

          def record_matches_db?(rec, db, dbs)
            rec[:kind] == Motherduck::KIND && db.is_a?(String) && dbs.include?(db) &&
              rec[:id].to_s.start_with?("#{db}:")
          end

          def validate_record_file!(rec, db)
            if rec[:part].to_s.empty?
              raise "the archive records MotherDuck database #{db} file #{rec[:id]} with no copy to restore from"
            end

            file = rec[:id][(db.length + 1)..]
            assert_archive_file!(file)
            assert_archive_file!(rec[:part])
            file
          end

          def resolve_source_file!(part_path_fn, part)
            source = part_path_fn.call(part)
            unless File.absolute_path?(source) && File.file?(source)
              raise 'The MotherDuck part resolver must name an absolute file path.'
            end

            source
          end

          def restore_database(database, files, token)
            import_dir = Dir.mktmpdir('mol-motherduck-')
            begin
              stage_import_files(import_dir, files)
              run_import(database, token, import_dir)
            ensure
              FileUtils.rm_rf(import_dir)
            end
          end

          def stage_import_files(import_dir, files)
            files.each do |file, source|
              dest = File.join(import_dir, file)
              FileUtils.mkdir_p(File.dirname(dest))
              File.binwrite(dest, File.binread(source))
            end
          end

          def run_import(database, token, import_dir)
            conn = open_connection('', token)
            begin
              quoted = database.gsub('"', '""')
              conn.run(%(CREATE DATABASE IF NOT EXISTS "#{quoted}"; USE "#{quoted}"; ) \
                       "IMPORT DATABASE '#{import_dir.gsub("'", "''")}'")
            ensure
              conn.disconnect_sync
            end
          rescue StandardError
            raise 'MotherDuck could not import the archived database.'
          end
        end

        # MotherDuck external-state provider (@molecule/api-project-archive-external-state-motherduck).
        class Motherduck
          include MotherduckValidation
          include MotherduckRestore

          KIND = 'motherduck'
          PART_PREFIX = 'database/motherduck/'
          DEFAULT_TOKEN_ENV = MotherduckValidation::DEFAULT_TOKEN_ENV

          attr_reader :kind

          def initialize(databases:, token: nil, token_env: DEFAULT_TOKEN_ENV, config: nil, connector: nil)
            @databases = databases
            @token = token
            @token_env = token_env || DEFAULT_TOKEN_ENV
            @config = config || {}
            @connector = connector
            @kind = KIND
          end

          def self.create_provider(databases:, token: nil, token_env: DEFAULT_TOKEN_ENV, config: nil, connector: nil)
            new(databases:, token:, token_env:, config:, connector:)
          end

          def capture(input)
            inp = input.transform_keys(&:to_sym)
            dbs = resolve_databases(inp[:projectId])
            token = resolve_token
            return { parts: [], records: [] } if dbs.empty?

            capture_all(dbs, token, inp[:workDir])
          end

          def restore(input)
            inp = input.transform_keys(&:to_sym)
            dbs = resolve_databases(inp[:projectId])
            token = resolve_token
            group_restore_records(inp, dbs).each { |database, files| restore_database(database, files, token) }
            nil
          end

          private

          def capture_all(dbs, token, work_dir)
            ctx = { parts: [], records: [], token:, stage: Dir.mktmpdir('motherduck-', work_dir) }
            dbs.each_with_index { |db, idx| capture_one(db, idx, ctx) }
            { parts: ctx[:parts], records: ctx[:records] }
          ensure
            FileUtils.rm_rf(ctx[:stage]) if ctx
          end

          def capture_one(database, index, ctx)
            export_dir = File.join(ctx[:stage], index.to_s)
            run_export(database, ctx[:token], export_dir)
            files = files_under(export_dir).sort
            assert_export_scripts!(files)
            files.each { |file| collect_exported_file(database, export_dir, file, ctx) }
          end

          def run_export(database, token, export_dir)
            conn = open_connection(database, token)
            begin
              conn.run("EXPORT DATABASE '#{export_dir.gsub("'", "''")}' (FORMAT PARQUET)")
            ensure
              conn.disconnect_sync
            end
          rescue StandardError
            raise 'MotherDuck could not export a configured database.'
          end

          def collect_exported_file(database, export_dir, file, ctx)
            assert_archive_file!(file)
            content = File.binread(File.join(export_dir, file))
            path = "#{PART_PREFIX}#{ProcessRunner.encode_uri_component(database)}/#{file}"
            meta = { 'engine' => KIND, 'database' => database, 'file' => file }
            ctx[:parts] << { path:, content:, kind: 'database', meta: }
            ctx[:records] << { kind: KIND, id: "#{database}:#{file}", part: path, detail: { database: } }
          end

          def open_connection(database, token)
            raise 'MotherDuck connector not configured.' unless @connector

            @connector.call(database.empty? ? 'md:' : "md:#{database}", @config.merge('motherduck_token' => token))
          end
        end
      end
    end
  end
end
