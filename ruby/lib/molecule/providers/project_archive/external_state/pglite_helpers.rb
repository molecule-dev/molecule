# frozen_string_literal: true

require 'fileutils'
require 'json'
require_relative 'process_runner'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # Directory declaration and capture verification helpers for PGlite external-state.
        module PgliteCaptureHelpers
          private

          def resolve_declared(project_id)
            dirs = @data_dirs.call(project_id)
            unless dirs.is_a?(Array) && dirs.all? { |d| d.is_a?(String) && !d.empty? }
              raise invalid_dirs_error(project_id, dirs)
            end

            parse_declared_entries(project_id, dirs)
          end

          def invalid_dirs_error(project_id, dirs)
            "dataDirs(#{JSON.generate(project_id)}) must return an array of data directories; " \
              "it returned #{ProcessRunner.js_type_tag(dirs)}. Refusing to read that as " \
              '"this project owns no database" — the caller destroys the project on a successful capture.'
          end

          def parse_declared_entries(project_id, dirs)
            seen = Set.new
            dirs.map do |dir|
              entry = classify_dir(project_id, dir)
              key = entry[:type] == :memory ? Pglite::MEMORY_DATA_DIR : entry[:path]
              unless seen.add?(key)
                raise "dataDirs(#{JSON.generate(project_id)}) named #{key} twice. Each database must be declared once."
              end

              entry
            end
          end

          def classify_dir(project_id, dir)
            return { type: :memory } if dir == Pglite::MEMORY_DATA_DIR
            if Pglite::SCHEME_RE.match?(dir)
              raise "dataDirs(#{JSON.generate(project_id)}) named #{dir}, which a server cannot reach. " \
                    "Only filesystem paths and \"#{Pglite::MEMORY_DATA_DIR}\" can be archived."
            end

            { type: :folder, path: File.expand_path(dir) }
          end

          def assert_data_dir!(data_dir, project_id)
            marker = File.stat(File.join(data_dir, 'PG_VERSION'))
            raise 'PG_VERSION is not a file' unless marker.file?
          rescue StandardError
            raise "dataDirs named #{data_dir} for project #{project_id}, but there is no PGlite data " \
                  'directory there. Refusing to treat a missing configured database as an absent one.'
          end

          def capture_entry(entry, work_dir, result)
            if entry[:type] == :memory
              result[:records] << { kind: Pglite::KIND, id: Pglite::MEMORY_DATA_DIR, detail: { durable: false } }
              return
            end

            capture_folder(entry[:path], work_dir, result)
          end

          def capture_folder(data_dir, work_dir, result)
            dump = require_ops.dump_data_dir(data_dir, @timeout)
            content, sha256 = verify_scratch_roundtrip(data_dir, work_dir, dump[:bytes])
            verify_loaded_dump!(data_dir, content, dump[:tables])
            append_captured_part(data_dir, { content:, sha256:, dump: }, result)
          end

          def verify_scratch_roundtrip(data_dir, work_dir, raw_bytes)
            bytes = raw_bytes.to_s.b
            sha256 = self.class.sha256_hex(bytes)
            scratch = File.join(work_dir, "#{ProcessRunner.encode_uri_component(data_dir)}.tar.gz")
            File.binwrite(scratch, bytes)
            content = File.binread(scratch)
            if content.bytesize != bytes.bytesize || self.class.sha256_hex(content) != sha256
              raise "the dump of #{data_dir} changed between being written and read back. Refusing to archive it."
            end

            [content, sha256]
          end

          def verify_loaded_dump!(data_dir, content, expected_tables)
            tar = self.class.inflate_dump(content, @max_data_dir_bytes)
            loaded = require_ops.count_loaded_dump(tar)
            assert_same_counts!(expected_tables, loaded, "the dump of #{data_dir} does not load back intact")
          end

          def append_captured_part(data_dir, payload, result)
            content = payload[:content]
            path = "#{Pglite::PART_PREFIX}#{ProcessRunner.encode_uri_component(data_dir)}.tar.gz"
            meta = { 'engine' => Pglite::KIND, 'dataDir' => data_dir,
                     'format' => Pglite::DUMP_FORMAT, 'sha256' => payload[:sha256] }
            result[:parts] << { path:, content:, kind: 'database', meta: }
            result[:records] << captured_record(data_dir, path, content.bytesize, payload)
          end

          def captured_record(data_dir, path, bytes, payload)
            dump = payload[:dump]
            { kind: Pglite::KIND, id: data_dir, part: path,
              detail: { format: Pglite::DUMP_FORMAT, sha256: payload[:sha256], bytes:,
                        tables: JSON.generate(dump[:tables]), postgresVersion: dump[:postgresVersion] } }
          end
        end

        # Restore plan validation and checksum checking for PGlite external-state.
        module PgliteRestorePlan
          private

          def build_restore_plans(inp, declared)
            folders = declared.select { |d| d[:type] == :folder }.to_set { |d| d[:path] }
            memory_ok = declared.any? { |d| d[:type] == :memory }
            inp[:records].each_with_object([]) do |raw, plans|
              plan = plan_one_record(raw.transform_keys(&:to_sym), inp, folders, memory_ok)
              plans << plan if plan
            end
          end

          def plan_one_record(rec, inp, folders, memory_ok)
            return validate_memory_record!(rec, inp[:projectId], memory_ok) if rec[:id] == Pglite::MEMORY_DATA_DIR

            validate_folder_record!(rec, inp[:projectId], folders)
            detail = read_detail!(rec)
            content = read_and_check_part!(rec, inp[:partPath], detail)
            check_folder_unoccupied!(rec[:id])
            { data_dir: rec[:id], tar: self.class.inflate_dump(content, @max_data_dir_bytes), tables: detail[:tables] }
          end

          def validate_memory_record!(rec, project_id, memory_ok)
            detail = (rec[:detail] || {}).transform_keys(&:to_sym)
            if rec[:part] || detail[:durable] != false
              raise 'the archive records an in-memory database with data attached'
            end
            unless memory_ok
              raise "the archive records an in-memory database, but dataDirs(#{JSON.generate(project_id)}) " \
                    "does not declare \"#{Pglite::MEMORY_DATA_DIR}\""
            end

            nil
          end

          def validate_folder_record!(rec, project_id, folders)
            raise "the archive records database #{rec[:id]} with no dump to restore from" if rec[:part].to_s.empty?
            return if folders.include?(rec[:id])

            raise "the archive holds the database #{rec[:id]}, but dataDirs(#{JSON.generate(project_id)}) " \
                  'does not name it. Refusing to report the project restored while one of its ' \
                  'databases has nowhere to go.'
          end

          def read_detail!(rec)
            detail = (rec[:detail] || {}).transform_keys(&:to_sym)
            check_detail_fields!(rec[:id], detail)
            { sha256: detail[:sha256], bytes: detail[:bytes], tables: parse_tables_detail!(rec[:id], detail[:tables]) }
          end

          def check_detail_fields!(id, detail)
            if detail[:format] != Pglite::DUMP_FORMAT
              raise "the archive records #{id} in format #{detail[:format]}; this provider reads #{Pglite::DUMP_FORMAT}"
            end
            unless detail[:sha256].is_a?(String) && Pglite::SHA256_RE.match?(detail[:sha256])
              raise "the archive records #{id} without a valid sha256"
            end
            return if detail[:bytes].is_a?(Integer) && detail[:bytes].positive?

            raise "the archive records #{id} without a valid byte size"
          end

          def parse_tables_detail!(id, raw_tables)
            parsed = JSON.parse(raw_tables.to_s)
            unless parsed.is_a?(Hash) && parsed.values.all?(String)
              raise "the archive records #{id} with malformed row counts"
            end

            parsed
          rescue JSON::ParserError
            raise "the archive records #{id} with unreadable row counts"
          end

          def read_and_check_part!(rec, part_path_fn, detail)
            content = File.binread(part_path_fn.call(rec[:part]))
            if content.bytesize != detail[:bytes] || self.class.sha256_hex(content) != detail[:sha256]
              raise "the dump of #{rec[:id]} does not match its recorded checksum " \
                    "(#{content.bytesize} bytes, expected #{detail[:bytes]}). Refusing to restore it."
            end

            content
          rescue Errno::ENOENT
            raise "the dump of #{rec[:id]} is missing from the archive"
          end
        end

        # Restore execution, folder-state checks, and rollback helpers for PGlite external-state.
        module PgliteRestoreHelpers
          include PgliteRestorePlan

          private

          def check_folder_unoccupied!(data_dir)
            return unless folder_state(data_dir) == :occupied

            raise "cannot restore #{data_dir}: something is already there. Restore into an empty " \
                  'or absent folder, so a live database is never overwritten.'
          end

          def folder_state(data_dir)
            info = File.stat(data_dir)
            return :occupied unless info.directory?

            Dir.empty?(data_dir) ? :empty : :occupied
          rescue Errno::ENOENT
            :absent
          end

          def execute_restore_plan(plan)
            before = folder_state(plan[:data_dir])
            raise "cannot restore #{plan[:data_dir]}: it was written to while restoring" if before == :occupied

            outcome = require_ops.load_data_dir(plan[:data_dir], plan[:tar], @timeout)
            assert_same_counts!(plan[:tables], outcome[:tables], "the restored database at #{plan[:data_dir]}")
          rescue StandardError => e
            cleanup_failed_restore(plan[:data_dir], before) unless e.is_a?(Pglite::JoinedInstanceError)
            raise
          end

          def cleanup_failed_restore(data_dir, before)
            FileUtils.rm_rf(data_dir)
            FileUtils.mkdir_p(data_dir) if before == :empty
          end

          def assert_same_counts!(expected, actual, what)
            exp = self.class.canonical_counts(expected)
            act = self.class.canonical_counts(actual)
            return if exp == act

            raise "#{what}: row counts do not match. Expected #{exp}, found #{act}."
          end

          def require_ops
            return @ops if @ops

            raise 'PGlite external-state datadir operations require an injected PGlite backend.'
          end
        end
      end
    end
  end
end
