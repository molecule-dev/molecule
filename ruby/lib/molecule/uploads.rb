# frozen_string_literal: true

require_relative 'core'
require_relative 'middleware/body'

module Molecule
  # Enforce the same active content policy for direct and multipart uploads.
  module Uploads
    extend Core

    bond_type 'uploads', error: 'Upload provider not configured. Call setProvider() first.'
    Body = Middleware::Body
    BLOCKED = %w[text/html application/xhtml+xml application/javascript text/javascript
                 application/x-javascript image/svg+xml text/xml application/xml].freeze
    INLINE = %w[image/png image/jpeg image/gif image/webp image/avif text/plain].freeze

    def self.base_type(mime) = mime.partition(';').first.strip.downcase

    def self.blocked?(mime)
      base = base_type(mime)
      subtype = base.split('/', 2).last.to_s
      BLOCKED.include?(base) || subtype.end_with?('+xml') || subtype.match?(/javascript|ecmascript|jscript|livescript/)
    end

    def self.inline?(mime)
      type = base_type(mime)
      INLINE.include?(type) || type.match?(%r{\A(?:audio|video)/[\w.+-]+\z})
    end

    def self.check!(info)
      return if info[:allowActiveTypes] == true

      type = base_type(info.fetch(:mimeType))
      return unless blocked?(type)

      raise Body::Refusal.new(415, 'uploads.error.fileTypeBlocked', "Files of type #{type} cannot be uploaded.", type:)
    end

    def self.receive(allow_active_types: false, **options)
      type = options[:types]&.find { |item| blocked?(item) }
      if type && !allow_active_types
        message = 'receiveUploads() lists {{type}}, a type a browser runs. Pass allowActiveTypes: true to store it, ' \
                  'and serve those files with sendUpload().'
        raise ArgumentError, I18n.t('uploads.error.activeTypeListed', { type: }, default: message)
      end

      Body.upload(**options, storage: -> { Route.new(provider, allow_active_types) })
    end

    Route = Data.define(:store, :active) do
      def upload(name, stream, info) = store.upload(name, stream, info.merge(allowActiveTypes: active))
      def delete_file(id) = store.delete_file(id)
    end

    def self.files(env, field = nil) = Body.uploads(env, field)

    def self.discard(env)
      store = provider
      files(env).group_by { |file| file.fetch(:fieldname) }.each do |field, entries|
        retained = entries.reject { |file| remove(store, file) }
        Body.set_uploads(env, field, retained)
      end
    end

    def self.remove(store, file)
      store.delete_file(file.fetch(:id))
      true
    rescue StandardError => e
      Bond.logger.warn('uploads: could not remove a file of a failed request', { id: file[:id], error: e.class.name })
      false
    end

    def self.send_upload(stream, filename: nil, inline: false, type: nil, size: nil)
      show = inline && type && inline?(type)
      headers = { 'content-type' => show ? base_type(type) : 'application/octet-stream',
                  'content-disposition' => disposition(show ? 'inline' : 'attachment', filename),
                  'x-content-type-options' => 'nosniff', 'content-security-policy' => "sandbox; default-src 'none'" }
      headers['content-length'] = size.to_s unless size.nil?
      [200, headers, Download.new(stream)]
    end

    def self.disposition(kind, filename)
      return kind if filename.to_s.empty?

      name = filename.encode('UTF-16LE', invalid: :replace).byteslice(0, 400).encode('UTF-8', invalid: :replace)
      ascii = name.gsub(/[^\x20-\x7e]|["\\%]/, '_')
      encoded = URI::DEFAULT_PARSER.escape(name, /[^A-Za-z0-9_.!~*'()-]/)
      %(#{kind}; filename="#{ascii}"; filename*=UTF-8''#{encoded})
    end

    # Avoid IO#each, which buffers a whole line for binary files.
    Download = Data.define(:stream) do
      def each
        while (bytes = stream.read(65_536))
          yield bytes
        end
      end

      def close = stream.close
    end
  end
end
