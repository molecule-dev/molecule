# frozen_string_literal: true

require 'fileutils'
require 'securerandom'
require_relative '../../uploads'

module Molecule
  module Providers
    # Open only regular files in a private directory. Client filenames are metadata.
    class FilesystemUploads
      ID = /\A[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z/

      def initialize(path = ENV.fetch('FILE_UPLOAD_PATH', 'uploads'))
        @root = File.expand_path(path)
        return if Dir.exist?(@root)

        FileUtils.mkdir_p(@root, mode: 0o700)
        File.open(File.join(@root, '.gitignore'), 'wx', 0o600) { |io| io.write("*\n") }
      end

      def ping
        raise Errno::EACCES unless File.writable?(@root)
      end

      def upload(fieldname, stream, info)
        Uploads.check!(info)
        id = SecureRandom.uuid
        size = write(File.join(@root, id), stream)
        { id:, fieldname:, filename: info[:filename].to_s[0, 1023], encoding: info.fetch(:encoding)[0, 1023],
          mimetype: info.fetch(:mimeType)[0, 255], size:, uploaded: true }
      end

      def abort_upload(file) = delete_file(file.fetch(:id))

      def delete_file(id)
        path = stored_path(id)
        File.unlink(path) if path
      end

      def get_file(id)
        path = stored_path(id)
        File.new(path, File::RDONLY | File::NOFOLLOW | File::NONBLOCK).binmode if path
      rescue Errno::ENOENT, Errno::ELOOP
        nil
      end

      def file_stream(id)
        raise ArgumentError, 'Invalid file ID' unless ID.match?(id)

        get_file(id) || raise(Errno::ENOENT, "no stored file has the id #{id}")
      end

      private

      def write(path, stream)
        File.open(path, 'wbx', 0o600) do |file|
          IO.copy_stream(stream, file)
        rescue StandardError
          File.unlink(path)
          raise
        end
      end

      def stored_path(id)
        return unless ID.match?(id)

        path = File.join(@root, id)
        path if File.lstat(path).file?
      rescue Errno::ENOENT, Errno::ENOTDIR, Errno::ENAMETOOLONG
        nil
      end
    end
  end
end
