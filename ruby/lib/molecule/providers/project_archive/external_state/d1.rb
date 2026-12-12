# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'tmpdir'
require_relative 'process_runner'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # Wrangler invocation and dump verification helpers for D1 external-state provider.
        module D1WranglerHelpers
          private

          def read_verified_dump(name, dump_path, bytes)
            content = File.binread(dump_path)
            if content.bytesize != bytes
              raise "the export of D1 database #{name} is #{content.bytesize} bytes on disk but " \
                    "#{bytes} were streamed. Refusing to archive a file that changed under us."
            end
            if content.empty?
              raise "the export of D1 database #{name} is empty. Refusing to treat a zero-byte export " \
                    'as an empty database — check the name, CLOUDFLARE_ACCOUNT_ID and the API token.'
            end
            content
          end

          def resolve_part_file!(part_path_fn, artifact_path)
            path = part_path_fn.call(artifact_path)
            stat = path.is_a?(String) && File.absolute_path?(path) ? safe_lstat(path) : nil
            raise 'The D1 part resolver must name an absolute file path.' unless stat&.file?

            path
          end

          def safe_lstat(path)
            File.lstat(path)
          rescue StandardError
            nil
          end

          def dump_to_file(args, dest_path)
            run_wrangler(args)
            info = safe_lstat(dest_path)
            raise 'Wrangler did not produce the D1 SQL export.' unless info&.file?

            info.size
          end

          def run_wrangler(args)
            tool = File.basename(@wrangler)
            pid = spawn_wrangler(tool, args)
            _, status = Process.waitpid2(pid)
            if status.signaled?
              raise "Database archive tool #{tool} terminated with SIG#{Signal.signame(status.termsig)}."
            end
            return if status.exitstatus.zero?

            raise "Database archive tool #{tool} exited with status #{status.exitstatus}."
          end

          def spawn_wrangler(tool, args)
            Process.spawn([@wrangler, @wrangler], *args, in: File::NULL, out: File::NULL, err: File::NULL)
          rescue Errno::ENOENT, Errno::EACCES
            raise "Could not start the #{tool} database archive tool."
          end
        end

        # Cloudflare D1 external-state provider (@molecule/api-project-archive-external-state-d1).
        class D1
          include D1WranglerHelpers

          KIND = 'd1'
          PART_PREFIX = 'database/d1/'
          CONTROL_CHAR_RE = /[\u0000-\u001f]/

          attr_reader :kind

          def initialize(database_names:, wrangler_path: 'wrangler', wrangler_args: [], remote: true)
            @database_names = database_names
            @wrangler = wrangler_path || 'wrangler'
            @wrangler_args = Array(wrangler_args)
            @remote = remote
            @kind = KIND
          end

          def self.create_provider(database_names:, wrangler_path: 'wrangler', wrangler_args: [], remote: true)
            new(database_names:, wrangler_path:, wrangler_args:, remote:)
          end

          def capture(input)
            inp = input.transform_keys(&:to_sym)
            names = resolve_names(inp[:projectId])
            return { parts: [], records: [] } if names.empty?

            capture_all(names, inp[:workDir])
          end

          def restore(input)
            inp = input.transform_keys(&:to_sym)
            names = resolve_names(inp[:projectId]).to_set
            destinations = plan_restore(inp, names)
            destinations.each do |name, path|
              run_wrangler(['d1', 'execute', name, *base_args, '--file', path])
            end
            nil
          end

          private

          def resolve_names(project_id)
            names = @database_names.call(project_id)
            raise invalid_names_error(project_id, names) unless valid_names_list?(names)
            raise 'databaseNames returned a duplicate D1 database name.' unless names.uniq.length == names.length

            names.dup
          end

          def valid_names_list?(names)
            names.is_a?(Array) && names.all? do |name|
              name.is_a?(String) && !name.empty? && !name.start_with?('-') && !CONTROL_CHAR_RE.match?(name)
            end
          end

          def invalid_names_error(project_id, names)
            "databaseNames(#{JSON.generate(project_id)}) must return an array of D1 database names; " \
              "it returned #{ProcessRunner.js_type_tag(names)}. Refusing to read that as " \
              '"this project owns no database" — the caller destroys the project on a successful capture.'
          end

          def base_args = [@remote == false ? '--local' : '--remote', *@wrangler_args]
          def part_path_for(name) = "#{PART_PREFIX}#{ProcessRunner.encode_uri_component(name)}.sql"

          def capture_all(names, work_dir)
            parts = []
            records = []
            scratch = Dir.mktmpdir('d1-', work_dir)
            begin
              names.each { |name| capture_one(name, scratch, parts, records) }
            ensure
              FileUtils.rm_rf(scratch)
            end
            { parts:, records: }
          end

          def capture_one(name, scratch, parts, records)
            dump_path = File.join(scratch, "#{ProcessRunner.encode_uri_component(name)}.sql")
            bytes = dump_to_file(['d1', 'export', name, *base_args, '--output', dump_path], dump_path)
            content = read_verified_dump(name, dump_path, bytes)
            path = part_path_for(name)
            parts << { path:, content:, kind: 'database', meta: { 'engine' => KIND, 'source' => name } }
            records << { kind: KIND, id: name, part: path }
          end

          def plan_restore(inp, names)
            destinations = {}
            inp[:records].each do |raw|
              rec = raw.transform_keys(&:to_sym)
              validate_restore_record!(rec, inp[:projectId], names, destinations)
              destinations[rec[:id]] = resolve_part_file!(inp[:partPath], rec[:part])
            end
            destinations
          end

          def validate_restore_record!(rec, project_id, names, destinations)
            raise "the archive records D1 database #{rec[:id]} with no export to restore from" if rec[:part].to_s.empty?
            unless names.include?(rec[:id])
              raise "the archive holds the D1 database #{rec[:id]}, but databaseNames(#{JSON.generate(project_id)}) " \
                    'does not name it. Refusing to report the project restored while one of its ' \
                    'databases has nowhere to go.'
            end
            return if rec[:kind] == KIND && !destinations.key?(rec[:id])

            raise 'The archived D1 database has an unexpected or duplicate destination.'
          end
        end
      end
    end
  end
end
