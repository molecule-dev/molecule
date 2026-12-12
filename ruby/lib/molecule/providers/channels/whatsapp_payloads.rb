# frozen_string_literal: true

module Molecule
  module Providers
    module Channels
      # Outbound Cloud API payload builders for WhatsApp.
      module WhatsAppPayloads
        private

        def pick_request_body(to, message)
          template = dig_field(message, :payload, :template)
          return build_template_body(to, template) if template.is_a?(Hash)

          buttons = field(message, :buttons)
          return build_interactive_body(to, field(message, :text), buttons) if rich_buttons?(message, buttons)

          try_media_body(to, message) || build_text_body(to, field(message, :text) || '')
        end

        def rich_buttons?(message, buttons)
          field(message, :kind).to_s == 'rich' && buttons.is_a?(Array) && !buttons.empty?
        end

        def try_media_body(to, message)
          first = first_media_attachment(message)
          return unless first

          merged = first.dup
          text = field(message, :text)
          merged[:caption] = text if !text.nil? && field(first, :caption).nil?
          build_media_body(to, merged)
        end

        def first_media_attachment(message)
          attachments = field(message, :attachments)
          return unless field(message, :kind).to_s == 'media' && attachments.is_a?(Array)

          attachments.first if attachments.first.is_a?(Hash)
        end

        def build_text_body(to, text)
          { messaging_product: 'whatsapp', recipient_type: 'individual', to:, type: 'text', text: { body: text } }
        end

        def build_interactive_body(to, text, buttons)
          items = buttons.first(3).map do |btn|
            { type: 'reply', reply: { id: field(btn, :value), title: field(btn, :label) } }
          end
          interactive = { type: 'button', action: { buttons: items } }
          interactive[:body] = { text: } if present?(text)
          { messaging_product: 'whatsapp', recipient_type: 'individual', to:, type: 'interactive', interactive: }
        end

        def build_template_body(to, template)
          params = field(template, :bodyParameters)
          tpl = { name: field(template, :name), language: { code: field(template, :language) } }
          if params.is_a?(Array) && !params.empty?
            tpl[:components] = [{ type: 'body', parameters: params.map { |val| { type: 'text', text: val } } }]
          end
          { messaging_product: 'whatsapp', recipient_type: 'individual', to:, type: 'template', template: tpl }
        end

        def build_media_body(to, attachment)
          url = field(attachment, :url)
          return unless present?(url)

          media_type = pick_media_type(attachment)
          inner = build_media_inner(url, attachment, media_type)
          { messaging_product: 'whatsapp', recipient_type: 'individual', to:,
            type: media_type, media_type.to_sym => inner }
        end

        def build_media_inner(url, attachment, media_type)
          inner = { link: url }
          caption = field(attachment, :caption)
          inner[:caption] = caption if !caption.nil? && !%w[audio sticker].include?(media_type)
          filename = field(attachment, :filename)
          inner[:filename] = filename if media_type == 'document' && present?(filename)
          inner
        end

        def pick_media_type(attachment)
          content_type = field(attachment, :contentType).to_s
          return content_type == 'image/webp' ? 'sticker' : 'image' if content_type.start_with?('image/')
          return 'audio' if content_type.start_with?('audio/')
          return 'video' if content_type.start_with?('video/')

          media_type_from_filename(field(attachment, :filename).to_s)
        end

        def media_type_from_filename(filename)
          return 'image' if /\.(?:png|jpe?g|gif)\z/i.match?(filename)
          return 'sticker' if /\.webp\z/i.match?(filename)
          return 'audio' if /\.(?:mp3|ogg|amr|aac|m4a)\z/i.match?(filename)
          return 'video' if /\.(?:mp4|3gp|mov)\z/i.match?(filename)

          'document'
        end
      end
    end
  end
end
