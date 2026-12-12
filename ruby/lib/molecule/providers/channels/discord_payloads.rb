# frozen_string_literal: true

module Molecule
  module Providers
    module Channels
      # Outbound REST payload builders and inbound interaction normalizers for Discord.
      module DiscordPayloads
        private

        def build_outbound_body(message)
          body = {}
          body[:content] = field(message, :text) if present?(field(message, :text))
          add_components(body, field(message, :buttons))
          add_embeds(body, field(message, :attachments))
          body[:thread_id] = field(message, :thread_id) if present?(field(message, :thread_id))
          body
        end

        def add_components(body, buttons)
          return unless buttons.is_a?(Array) && !buttons.empty?

          items = buttons.map { |btn| { type: 2, style: 1, label: field(btn, :label), custom_id: field(btn, :value) } }
          body[:components] = [{ type: 1, components: items }]
        end

        def add_embeds(body, attachments)
          return unless attachments.is_a?(Array) && !attachments.empty?

          embeds = attachments.filter_map { |att| build_embed(att) }
          body[:embeds] = embeds unless embeds.empty?
        end

        def build_embed(attachment)
          url = field(attachment, :url)
          return unless present?(url)

          embed = { url: }
          embed[:description] = field(attachment, :caption) if present?(field(attachment, :caption))
          embed[:image] = { url: } if field(attachment, :contentType).to_s.start_with?('image/')
          embed
        end

        def extract_user_id(payload)
          coalesce(dig_field(payload, :member, :user, :id), dig_field(payload, :user, :id),
                   dig_field(payload, :author, :id), '')
        end

        def extract_inbound_text(payload)
          case field(payload, :type)
          when 2 then slash_command_text(payload)
          when 3 then dig_field(payload, :data, :custom_id)
          else
            content = field(payload, :content)
            content if content.is_a?(String)
          end
        end

        def slash_command_text(payload)
          cmd_name = dig_field(payload, :data, :name)
          present?(cmd_name) ? "/#{cmd_name}" : nil
        end

        def normalise_attachments(attachments)
          return [] unless attachments.is_a?(Array) && !attachments.empty?

          attachments.map do |att|
            { filename: field(att, :filename), contentType: field(att, :content_type), url: field(att, :url) }.compact
          end
        end
      end
    end
  end
end
