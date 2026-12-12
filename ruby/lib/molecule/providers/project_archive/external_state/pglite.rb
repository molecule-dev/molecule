# frozen_string_literal: true

require 'digest'
require 'json'
require 'stringio'
require 'zlib'
require_relative '../../database_alt/pglite'
require_relative 'pglite_helpers'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # PGlite external-state provider (@molecule/api-project-archive-external-state-pglite).
        class Pglite
          include PgliteCaptureHelpers
          include PgliteRestoreHelpers

          KIND = 'pglite'
          DUMP_FORMAT = 'pglite-datadir-tar-gzip'
          PART_PREFIX = 'database/pglite/'
          DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000
          DEFAULT_MAX_DATA_DIR_BYTES = 2 * (1024**3)
          SCHEME_RE = %r{\A[a-z][a-z0-9+.-]*://}i
          SHA256_RE = /\A[0-9a-f]{64}\z/
          MEMORY_DATA_DIR = DatabaseAlt::Pglite::MEMORY_DATA_DIR

          # Raised when another pool in this process holds the restore target folder.
          class JoinedInstanceError < StandardError
            def initialize(data_dir)
              super("the PGlite data directory #{data_dir} is already open in this process, so the archived " \
                    'database cannot be loaded into it. End the pools using it and restore again.')
            end
          end

          attr_reader :kind

          def initialize(data_dirs:, acquire_timeout_millis: DEFAULT_ACQUIRE_TIMEOUT_MS,
                         max_data_dir_bytes: DEFAULT_MAX_DATA_DIR_BYTES, datadir_ops: nil)
            @data_dirs = data_dirs
            @timeout = acquire_timeout_millis || DEFAULT_ACQUIRE_TIMEOUT_MS
            @max_data_dir_bytes = max_data_dir_bytes || DEFAULT_MAX_DATA_DIR_BYTES
            @ops = datadir_ops
            @kind = KIND
          end

          def self.sha256_hex(bytes) = Digest::SHA256.hexdigest(bytes.to_s.b)

          def self.canonical_counts(counts)
            str_map = counts.transform_keys(&:to_s)
            JSON.generate(str_map.keys.sort.map { |k| [k, str_map[k]] })
          end

          def self.inflate_dump(gzip_bytes, max_bytes)
            out = String.new(encoding: Encoding::ASCII_8BIT)
            Zlib::GzipReader.wrap(StringIO.new(gzip_bytes.to_s.b)) do |reader|
              while (chunk = reader.read([65_536, max_bytes - out.bytesize + 1].min))
                out << chunk
                raise Zlib::Error, 'max_bytes exceeded' if out.bytesize > max_bytes
              end
            end
            out
          rescue Zlib::Error
            raise "the PGlite dump is not a valid gzip stream of at most #{max_bytes} bytes"
          end

          def self.create_provider(**opts)
            norm = opts.transform_keys(&:to_sym)
            timeout = norm[:acquireTimeoutMillis] || norm[:acquire_timeout_millis] || DEFAULT_ACQUIRE_TIMEOUT_MS
            max_bytes = norm[:maxDataDirBytes] || norm[:max_data_dir_bytes] || DEFAULT_MAX_DATA_DIR_BYTES
            new(data_dirs: norm[:dataDirs] || norm[:data_dirs], acquire_timeout_millis: timeout,
                max_data_dir_bytes: max_bytes, datadir_ops: norm[:datadir_ops])
          end

          def capture(input)
            inp = input.transform_keys(&:to_sym)
            declared = resolve_declared(inp[:projectId])
            declared.each { |entry| assert_data_dir!(entry[:path], inp[:projectId]) if entry[:type] == :folder }
            result = { parts: [], records: [] }
            declared.each { |entry| capture_entry(entry, inp[:workDir], result) }
            result
          end

          def restore(input)
            inp = input.transform_keys(&:to_sym)
            declared = resolve_declared(inp[:projectId])
            build_restore_plans(inp, declared).each { |plan| execute_restore_plan(plan) }
            nil
          end
        end
      end
    end
  end
end
