# frozen_string_literal: true

require 'nokogiri'
require 'cgi'

module Molecule
  module Providers
    module Templating
      # Extracts mj-head metadata and assembles the responsive HTML email shell.
      module MjmlHead
        module_function

        def extract(head)
          info = { title: '', preview: '', styles: [], fonts: [], defaults: {}, classes: {}, breakpoint: '480px' }
          return info unless head

          head.element_children.each { |child| apply_element(child, info) }
          info
        end

        def apply_element(node, info)
          case node.name
          when 'mj-title' then info[:title] = node.text.strip
          when 'mj-preview' then info[:preview] = node.text.strip
          when 'mj-style' then info[:styles] << node.text
          else apply_meta_element(node, info)
          end
        end

        def apply_meta_element(node, info)
          case node.name
          when 'mj-font' then info[:fonts] << node['href'] if node['href']
          when 'mj-breakpoint' then info[:breakpoint] = node['width'] if node['width']
          when 'mj-attributes' then collect_attributes(node, info)
          end
        end

        def collect_attributes(attrs_node, info)
          attrs_node.element_children.each { |child| record_attribute(child, info) }
        end

        def record_attribute(node, info)
          map = node.attributes.transform_values(&:value)
          if node.name == 'mj-class'
            name = map.delete('name')
            info[:classes][name] = map if name
          else
            info[:defaults][node.name] = (info[:defaults][node.name] || {}).merge(map)
          end
        end

        def assemble(head, body_node, body_html)
          "<!doctype html>\n<html xmlns=\"http://www.w3.org/1999/xhtml\"><head>" \
            "<title>#{esc(head[:title])}</title>" \
            '<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">' \
            '<meta name="viewport" content="width=device-width, initial-scale=1">' \
            "#{font_links(head)}<style type=\"text/css\">body{margin:0;padding:0;}#{head[:styles].join("\n")}</style>" \
            "</head><body#{body_style(body_node)}>#{preview_div(head)}<div>#{body_html}</div></body></html>"
        end

        def body_style(body_node)
          bg = body_node&.[]('background-color')
          bg ? " style=\"word-spacing:normal;background-color:#{esc(bg)};\"" : ' style="word-spacing:normal;"'
        end

        def preview_div(head)
          return '' if head[:preview].empty?

          "<div style=\"display:none;font-size:1px;max-height:0;overflow:hidden;\">#{esc(head[:preview])}</div>"
        end

        def font_links(head)
          head[:fonts].map { |href| "<link href=\"#{esc(href)}\" rel=\"stylesheet\" type=\"text/css\">" }.join
        end

        def esc(val) = CGI.escapeHTML(val.to_s)
      end

      # Renders individual MJML body elements to email-safe table HTML.
      module MjmlElements
        module_function

        def render(node, head)
          attrs = resolved_attrs(node, head)
          render_layout(node, attrs, head) || render_leaf(node, attrs) || node.inner_html
        end

        def render_layout(node, attrs, head)
          case node.name
          when 'mj-section', 'mj-wrapper' then render_section(node, attrs, head)
          when 'mj-column', 'mj-group' then render_column(node, attrs, head)
          when 'mj-hero', 'mj-navbar', 'mj-social' then render_container(node, head)
          end
        end

        def render_leaf(node, attrs)
          case node.name
          when 'mj-text' then MjmlLeafElements.render_text(node, attrs)
          when 'mj-button' then MjmlLeafElements.render_button(node, attrs)
          when 'mj-image' then MjmlLeafElements.render_image(attrs)
          when 'mj-divider' then MjmlLeafElements.render_divider(attrs)
          else MjmlLeafElements.render_misc(node, attrs)
          end
        end

        def resolved_attrs(node, head)
          base = (head[:defaults]['mj-all'] || {}).merge(head[:defaults][node.name] || {})
          raw = node.attributes.transform_values(&:value)
          base.merge(class_attrs(raw['mj-class'], head[:classes])).merge(raw)
        end

        def class_attrs(names, classes)
          names.to_s.split(/\s+/).reduce({}) { |acc, name| acc.merge(classes[name] || {}) }
        end

        def render_section(node, attrs, head)
          bg = attrs['background-color'] ? "background:#{esc(attrs['background-color'])};" : ''
          pad = attrs['padding'] ? "padding:#{esc(attrs['padding'])};" : 'padding:20px 0;'
          inner = node.element_children.map { |child| render(child, head) }.join
          "<div style=\"#{bg}margin:0px auto;max-width:600px;\"><table align=\"center\" border=\"0\" " \
            "cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\" style=\"#{bg}width:100%;\">" \
            "<tbody><tr><td style=\"direction:ltr;font-size:0px;#{pad}text-align:center;\">" \
            "#{inner}</td></tr></tbody></table></div>"
        end

        def render_column(node, attrs, head)
          width = attrs['width'] || '100%'
          inner = node.element_children.map { |child| "<tr><td>#{render(child, head)}</td></tr>" }.join
          "<div class=\"mj-column-per-100\" style=\"display:inline-block;vertical-align:top;width:#{esc(width)};\">" \
            '<table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%">' \
            "<tbody>#{inner}</tbody></table></div>"
        end

        def render_container(node, head)
          "<div>#{node.element_children.map { |child| render(child, head) }.join}</div>"
        end

        def esc(val) = CGI.escapeHTML(val.to_s)
      end

      # Renders leaf MJML components (text, button, image, divider, spacer, table, links).
      module MjmlLeafElements
        module_function

        def render_misc(node, attrs)
          case node.name
          when 'mj-spacer' then render_spacer(attrs)
          when 'mj-table' then render_table(node)
          when 'mj-navbar-link', 'mj-social-element' then render_link_el(node, attrs)
          end
        end

        def render_text(node, attrs)
          "<div style=\"#{text_style(attrs)}\">#{node.inner_html}</div>"
        end

        def text_style(attrs)
          parts = ["font-family:#{esc(attrs['font-family'] || 'Ubuntu, Helvetica, Arial, sans-serif')}",
                   "font-size:#{esc(attrs['font-size'] || '13px')}",
                   "color:#{esc(attrs['color'] || '#000000')}",
                   "text-align:#{esc(attrs['align'] || 'left')}"]
          parts << "font-weight:#{esc(attrs['font-weight'])}" if attrs['font-weight']
          parts.join(';')
        end

        def render_button(node, attrs)
          style = button_style(attrs)
          href = attrs['href']
          inner = node.inner_html
          tag = if href
                  "<a href=\"#{esc(href)}\" style=\"#{style}\" target=\"_blank\">#{inner}</a>"
                else
                  "<p style=\"#{style}\">#{inner}</p>"
                end
          '<table border="0" cellpadding="0" cellspacing="0" role="presentation">' \
            "<tbody><tr><td>#{tag}</td></tr></tbody></table>"
        end

        def button_style(attrs)
          bg = esc(attrs['background-color'] || '#414141')
          color = esc(attrs['color'] || '#ffffff')
          "display:inline-block;background:#{bg};color:#{color};padding:10px 25px;" \
            'text-decoration:none;border-radius:3px;'
        end

        def render_image(attrs)
          w_attr = attrs['width'] ? " width=\"#{esc(attrs['width'])}\"" : ''
          "<img alt=\"#{esc(attrs['alt'] || '')}\" src=\"#{esc(attrs['src'] || '')}\"#{w_attr} " \
            'style="border:0;display:block;height:auto;max-width:100%;" />'
        end

        def render_divider(attrs)
          border = "#{esc(attrs['border-width'] || '4px')} " \
                   "#{esc(attrs['border-style'] || 'solid')} #{esc(attrs['border-color'] || '#000000')}"
          "<p style=\"border-top:#{border};font-size:1px;margin:0px auto;width:100%;\"></p>"
        end

        def render_spacer(attrs)
          h_val = esc(attrs['height'] || '20px')
          "<div style=\"height:#{h_val};line-height:#{h_val};\">&#8202;</div>"
        end

        def render_table(node)
          "<table cellpadding=\"0\" cellspacing=\"0\" width=\"100%\" border=\"0\">#{node.inner_html}</table>"
        end

        def render_link_el(node, attrs)
          href = esc(attrs['href'] || '#')
          "<a href=\"#{href}\" style=\"display:inline-block;padding:10px;\">#{node.inner_html}</a>"
        end

        def esc(val) = CGI.escapeHTML(val.to_s)
      end

      # Validates and compiles MJML documents to responsive email HTML using Nokogiri.
      class MjmlCompiler
        ALLOWED_CHILDREN = {
          'mjml' => %w[mj-head mj-body],
          'mj-head' => %w[mj-title mj-preview mj-attributes mj-style mj-font mj-breakpoint mj-raw mj-html-attributes],
          'mj-body' => %w[mj-section mj-wrapper mj-hero mj-raw],
          'mj-wrapper' => %w[mj-section mj-raw],
          'mj-section' => %w[mj-column mj-group mj-raw],
          'mj-group' => %w[mj-column mj-raw],
          'mj-hero' => %w[mj-text mj-button mj-image mj-divider mj-spacer mj-raw],
          'mj-column' => %w[mj-text mj-button mj-image mj-divider mj-spacer mj-table mj-raw mj-navbar mj-social
                            mj-accordion mj-carousel],
          'mj-navbar' => %w[mj-navbar-link],
          'mj-social' => %w[mj-social-element]
        }.freeze

        def initialize(options = {})
          @validation_level = (options[:validationLevel] || 'soft').to_s
          @minify = options[:minify] == true
          @beautify = options[:beautify] == true
          @file_path = options[:filePath]
          @ignore_includes = options.fetch(:ignoreIncludes, @file_path.nil?)
        end

        def compile(source)
          expanded = @ignore_includes ? source : expand_includes(source, @file_path)
          doc = Nokogiri::XML(expanded)
          errors = @validation_level == 'skip' ? [] : validate_doc(doc)
          html = build_html(doc)
          html = minify_html(html) if @minify
          { html:, errors: }
        end

        private

        def expand_includes(source, base_path)
          return source unless base_path

          dir = File.dirname(base_path)
          source.gsub(%r{<mj-include\s+path=["']([^"']+)["']\s*/?>}) do
            target = File.expand_path(Regexp.last_match(1), dir)
            File.exist?(target) ? File.read(target) : ''
          end
        end

        def validate_doc(doc)
          errors = []
          root = doc.root
          return [{ formattedMessage: 'Malformed MJML: missing <mjml> root element' }] unless root&.name == 'mjml'

          validate_node(root, errors)
          errors
        end

        def validate_node(node, errors)
          allowed = ALLOWED_CHILDREN[node.name]
          return unless allowed

          node.element_children.each do |child|
            unless allowed.include?(child.name)
              msg = "Element #{child.name} doesn't exist or is not allowed inside #{node.name}"
              errors << { formattedMessage: msg }
            end
            validate_node(child, errors)
          end
        end

        def build_html(doc)
          root = doc.root
          return '' unless root

          head_info = MjmlHead.extract(root.at_xpath('mj-head'))
          body_node = root.at_xpath('mj-body')
          body_html = body_node ? render_body(body_node, head_info) : ''
          MjmlHead.assemble(head_info, body_node, body_html)
        end

        def render_body(body_node, head)
          body_node.element_children.map { |child| MjmlElements.render(child, head) }.join
        end

        def minify_html(html) = html.gsub(/>\s+</, '><').gsub(/\s{2,}/, ' ').strip
      end
    end
  end
end
