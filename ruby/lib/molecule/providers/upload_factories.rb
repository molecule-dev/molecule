# frozen_string_literal: true

module Molecule
  module Providers
    # Manifest defaults use local storage unless a remote backend is explicitly selected.
    module UploadFactories
      def self.build(name)
        require_relative '../middleware/multipart'
        require_relative "uploads/#{name}"
        body = Middleware::Body
        body.upload_factory = body::Multipart.method(:new) unless body.upload_factory
        public_send(name)
      end

      def self.filesystem
        require_relative 'uploads/filesystem'
        FilesystemUploads.new
      end

      def self.s3
        S3Uploads.new(bucket: ENV['AWS_S3_BUCKET'] || ENV.fetch('BUCKET_NAME', nil),
                      region: ENV['AWS_S3_REGION'] || ENV['AWS_REGION'] || 'us-east-1',
                      endpoint: ENV['AWS_S3_ENDPOINT'] || ENV.fetch('AWS_ENDPOINT_URL_S3', nil),
                      force_path_style: ENV['AWS_S3_FORCE_PATH_STYLE'] == 'true')
      end

      def self.encrypted
        EncryptedUploads.new(inner: filesystem)
      end

      def self.mirror
        replica = ENV.fetch('FILE_UPLOAD_MIRROR_PATH')
        primary = filesystem
        MirrorUploads.new(targets: [{ name: 'primary', provider: primary },
                                    { name: 'replica', provider: FilesystemUploads.new(replica) }])
      end
    end
  end
end
