# frozen_string_literal: true

module Molecule
  module Providers
    module Channels
      # Inbound Cloud API webhook normalizers for WhatsApp.
      module WhatsAppInbound
        MEDIA_TYPES = %w[image audio video document sticker].freeze

        private

        def extract_change_value(payload)
          entry = field(payload, :entry)
          first_entry = entry.is_a?(Array) ? entry.first : nil
          changes = field(first_entry, :changes)
          field(changes.is_a?(Array) ? changes.first : nil, :value)
        end

        def inbound_from_message(msg, full_payload)
          ts = field(msg, :timestamp)
          received = present?(ts) && /\A\s*[+-]?\d+/.match?(ts.to_s) ? Time.at(ts.to_i).utc : Time.now.utc
          result = { from: field(msg, :from), channel: 'whatsapp', payload: full_payload, receivedAt: received }
          populate_inbound_variant(result, msg)
          result
        end

        def populate_inbound_variant(result, msg)
          type = field(msg, :type)
          return populate_media_variant(result, msg, type) if MEDIA_TYPES.include?(type)

          text = variant_text(type, msg)
          result[:text] = text unless text.nil?
        end

        def variant_text(type, msg)
          case type
          when 'text' then dig_field(msg, :text, :body)
          when 'button' then coalesce(dig_field(msg, :button, :payload), dig_field(msg, :button, :text))
          when 'interactive' then interactive_reply_id(field(msg, :interactive))
          when 'location' then format_location(field(msg, :location))
          end
        end

        def interactive_reply_id(reply)
          coalesce(dig_field(reply, :button_reply, :id), dig_field(reply, :list_reply, :id),
                   dig_field(reply, :button_reply, :title), dig_field(reply, :list_reply, :title))
        end

        def format_location(loc)
          return unless loc.is_a?(Hash)

          parts = ["#{field(loc, :latitude)},#{field(loc, :longitude)}"]
          parts << field(loc, :name) if present?(field(loc, :name))
          parts << field(loc, :address) if present?(field(loc, :address))
          parts.join(' ')
        end

        def populate_media_variant(result, msg, type)
          media = field(msg, type.to_sym)
          return unless media.is_a?(Hash)

          att = { filename: present_field(media, :filename),
                  contentType: present_field(media, :mime_type),
                  caption: present_field(media, :caption) }.compact
          result[:attachments] = [att]
          caption = field(media, :caption)
          result[:text] = caption unless caption.nil?
        end

        def present_field(hash, key)
          val = field(hash, key)
          val if present?(val)
        end
      end
    end
  end
end
