# frozen_string_literal: true

require 'json'
require 'securerandom'
require 'time'
require_relative 'format'

module Molecule
  module Providers
    module Audit
      # Reads and filters NDJSON audit log files while skipping symlinks and corrupt lines.
      module FileReader
        module_function

        def read_all(directory, file_prefix, query_options)
          records = list_files(directory, file_prefix).flat_map { |path| read_file(path, query_options) }
          records.sort { |left, right| compare_records(left, right) }
        end

        def list_files(directory, file_prefix)
          Dir.children(directory)
             .select { |name| log_file?(directory, name, file_prefix) }
             .sort.reverse
             .map { |name| File.join(directory, name) }
        rescue StandardError
          []
        end

        def log_file?(directory, name, file_prefix)
          return false unless name.start_with?(file_prefix) && name.end_with?('.ndjson')

          File.lstat(File.join(directory, name)).file?
        rescue StandardError
          false
        end

        def read_file(path, query_options)
          content = File.open(path, File::RDONLY | File::NOFOLLOW, encoding: 'UTF-8', &:read)
          content.split("\n").filter_map { |line| parse_line(line, query_options) }
        rescue StandardError
          []
        end

        def parse_line(line, query_options)
          return nil if line.empty?

          record = deserialize(JSON.parse(line))
          return nil unless valid_record?(record) && matches_query?(record, query_options)

          record
        rescue StandardError
          nil
        end

        def deserialize(raw)
          return nil unless raw.is_a?(Hash)

          record = raw.transform_keys(&:to_sym)
          record[:timestamp] = Time.parse(record[:timestamp].to_s)
          record
        end

        def valid_record?(record)
          return false unless record.is_a?(Hash)

          %i[id actor action resource].all? { |key| record[key].is_a?(String) } && record[:timestamp].is_a?(Time)
        end

        def matches_query?(record, query_options)
          matches_fields?(record, query_options) && matches_dates?(record, query_options)
        end

        def matches_fields?(record, query_options)
          [%i[actor actor], %i[action action], %i[resource resource], %i[resource_id resourceId]].all? do |snake, camel|
            expected = Format.fetch_opt(query_options, snake, camel)
            !expected || record[camel] == expected
          end
        end

        def matches_dates?(record, query_options)
          start_date = Format.fetch_opt(query_options, :start_date, :startDate)
          end_date = Format.fetch_opt(query_options, :end_date, :endDate)
          return false if start_date && record[:timestamp] < Format.parse_time(start_date)
          return false if end_date && record[:timestamp] > Format.parse_time(end_date)

          true
        end

        def compare_records(left, right)
          diff = right[:timestamp].to_f <=> left[:timestamp].to_f
          diff.zero? ? (right[:id] <=> left[:id]) : diff
        end
      end

      # File-based NDJSON audit provider with size-based log rotation.
      class FileStore
        DEFAULT_DIRECTORY = './audit-logs'
        DEFAULT_MAX_FILE_SIZE = 10_485_760
        DEFAULT_PREFIX = 'audit'
        PREFIX_RE = /\A[a-zA-Z0-9][a-zA-Z0-9._-]*\z/

        def initialize(directory: DEFAULT_DIRECTORY, max_file_size: nil, file_prefix: nil, **compat)
          @directory = directory
          @max_file_size = max_file_size.nil? ? compat.fetch(:maxFileSize, DEFAULT_MAX_FILE_SIZE) : max_file_size
          @file_prefix = file_prefix || compat[:filePrefix] || DEFAULT_PREFIX
          validate_config!
          @current_file = nil
          @mutex = Mutex.new
        end

        def log(entry)
          record = build_record(entry)
          line = "#{JSON.generate(record)}\n"
          date = record[:timestamp][0, 10]
          @mutex.synchronize { append_line(date, line) }
          nil
        end

        def query(query_options = {})
          page, per_page = Format.page_bounds(query_options)
          all_records = FileReader.read_all(@directory, @file_prefix, query_options)
          total = all_records.length
          offset = (page - 1) * per_page
          { data: all_records.slice(offset, per_page) || [], total:, page:, perPage: per_page,
            totalPages: (total.to_f / per_page).ceil }
        end

        def export(query_options = {}, format = 'json')
          Format.export_records(FileReader.read_all(@directory, @file_prefix, query_options), format)
        end

        private

        def validate_config!
          unless @file_prefix.is_a?(String) && PREFIX_RE.match?(@file_prefix)
            raise TypeError, 'Audit file prefix must be a name without path separators.'
          end
          return if @max_file_size.is_a?(Integer) && @max_file_size >= 1

          raise RangeError, 'Audit log rotation size must be positive.'
        end

        def build_record(entry)
          record = { id: SecureRandom.uuid, actor: Format.fetch_opt(entry, :actor, :actor),
                     action: Format.fetch_opt(entry, :action, :action),
                     resource: Format.fetch_opt(entry, :resource, :resource) }
          add_optional(record, entry)
          record[:timestamp] = Time.now.utc.iso8601(3)
          record
        end

        def add_optional(record, entry)
          [%i[resource_id resourceId], %i[details details], %i[ip ip], %i[user_agent userAgent]].each do |snake, camel|
            val = Format.fetch_opt(entry, snake, camel)
            record[camel] = val unless val.nil?
          end
        end

        def append_line(date, line)
          path = write_file_path(date, line.bytesize)
          flags = File::WRONLY | File::CREAT | File::APPEND | File::NOFOLLOW
          File.open(path, flags, 0o600) { |file| file.write(line) }
          @current_file = { date:, path: }
        end

        def write_file_path(date, byte_length)
          path = current_file_path(date)
          size = File.stat(path).size
          return rotated_path(date) if size.positive? && size + byte_length > @max_file_size

          path
        rescue Errno::ENOENT
          path
        end

        def current_file_path(date)
          return @current_file[:path] if @current_file && @current_file[:date] == date

          File.join(@directory, "#{@file_prefix}-#{date}.ndjson")
        end

        def rotated_path(date)
          stamp = "#{(Time.now.to_f * 1000).to_i}#{Process.clock_gettime(Process::CLOCK_MONOTONIC, :nanosecond)}"
          File.join(@directory, "#{@file_prefix}-#{date}-#{stamp}.ndjson")
        end
      end
    end
  end
end
