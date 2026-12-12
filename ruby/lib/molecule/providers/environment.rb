# frozen_string_literal: true

require 'tempfile'

module Molecule
  module Providers
    # Parse local environment files as data without shell evaluation or interpolation.
    module EnvFile
      ESCAPES = { 'n' => "\n", 'r' => "\r", 't' => "\t", '"' => '"', '\\' => '\\' }.freeze
      ENCODE = ESCAPES.invert.freeze

      def self.read(path)
        File.foreach(path).each_with_object({}) do |line, entries|
          line = line.strip
          next if line.empty? || line.start_with?('#')

          name, delimiter, value = line.partition('=')
          entries[name.strip] = decode(value.strip) unless delimiter.empty? || name.empty?
        end
      rescue Errno::ENOENT
        {}
      end

      def self.decode(value)
        return value[1...-1] if value.start_with?("'") && value.end_with?("'")
        return value unless value.start_with?('"') && value.end_with?('"')

        value[1...-1].gsub(/\\([nrt"\\])/) { ESCAPES.fetch(Regexp.last_match(1)) }
      end

      def self.encode(value)
        return value unless value.match?(/[\s"'#\\]/)

        escaped = value.gsub(/[\n\r\t"\\]/) { |char| "\\#{ENCODE.fetch(char)}" }
        %("#{escaped}")
      end

      def self.write(path, key, value)
        target = File.exist?(path) || File.symlink?(path) ? File.realpath(path) : path
        entries = read(target)
        value.nil? ? entries.delete(key) : entries[key] = value
        replace_file(target, entries)
      end

      def self.replace_file(target, entries)
        Tempfile.create('.molecule-', File.dirname(target)) do |file|
          file.puts entries.map { |name, item| "#{name}=#{encode(item)}" }.join("\n")
          file.flush
          file.fsync
          file.close
          File.rename(file.path, target)
        end
      end
    end

    # Later layers override earlier files. Only the highest-priority file is writable.
    class Environment
      def initialize(path: '.env', layers: nil, override: false)
        @layers = layers || [path]
        @override = override
        @mutex = Mutex.new
      end

      def name = 'env'
      def available? = true
      def set(key, value) = update(key, value)
      def delete(key) = update(key, nil)

      def get(key)
        return ENV.fetch(key) if !@override && ENV.key?(key)

        values.fetch(key) { ENV.fetch(key, nil) }
      end

      def get_many(keys) = keys.to_h { |key| [key, get(key)] }

      def sync_to_env(keys)
        entries = values
        keys.each do |key|
          ENV[key] = entries[key] if entries.key?(key) && (@override || !ENV.key?(key))
        end
      end

      private

      def values
        @mutex.synchronize { @values ||= @layers.each_with_object({}) { |path, data| data.merge!(EnvFile.read(path)) } }
      end

      def update(key, value)
        raise TypeError, 'Invalid environment variable name.' unless /\A[a-zA-Z_][a-zA-Z_0-9]*\z/.match?(key)
        raise TypeError, 'Environment variables cannot contain NUL.' if value&.include?("\0")

        @mutex.synchronize do
          EnvFile.write(@layers.last, key, value)
          @values = nil
          ENV[key] = value
        end
      end
    end
  end
end
