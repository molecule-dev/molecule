# frozen_string_literal: true

require_relative 'xml_helpers'

module Molecule
  module Utilities
    module ExportPptx
      # Slide, notesSlide, and DrawingML element XML builders.
      module SlideXml
        PML_NS = StaticParts::PML_NS
        DML_NS = StaticParts::DML_NS
        REL_NS = StaticParts::REL_NS
        CHART_NS = ChartXml::CHART_NS

        ALIGN_MAP = { 'left' => 'l', 'center' => 'ctr', 'right' => 'r', 'justify' => 'just' }.freeze
        VALIGN_MAP = { 'top' => 't', 'middle' => 'ctr', 'bottom' => 'b' }.freeze
        SHAPE_MAP = {
          'rect' => 'rect', 'roundedRect' => 'roundRect',
          'ellipse' => 'ellipse', 'line' => 'line'
        }.freeze

        module_function

        def slide_xml(background, elements_xml)
          bg_xml = background ? background_xml(background) : ''
          %(#{XmlHelpers::XML_DECL}<p:sld xmlns:p="#{PML_NS}" xmlns:a="#{DML_NS}" xmlns:r="#{REL_NS}">) \
            "<p:cSld>#{bg_xml}<p:spTree>" \
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' \
            "<p:grpSpPr/>#{elements_xml}</p:spTree></p:cSld></p:sld>"
        end

        def background_xml(color)
          hex = XmlHelpers.escape_xml(XmlHelpers.strip_hash(color))
          %(<p:bg><p:bgPr><a:solidFill><a:srgbClr val="#{hex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>)
        end

        def slide_rels_xml(rels)
          items = rels.map do |rel|
            %(<Relationship Id="#{rel[:id]}" Type="#{rel[:type]}" Target="#{rel[:target]}"/>)
          end.join
          %(#{XmlHelpers::XML_DECL}<Relationships xmlns="#{StaticParts::PKG_REL_NS}">#{items}</Relationships>)
        end

        def notes_xml(notes_text)
          escaped = XmlHelpers.escape_xml(notes_text)
          %(#{XmlHelpers::XML_DECL}<p:notes xmlns:p="#{PML_NS}" xmlns:a="#{DML_NS}" xmlns:r="#{REL_NS}">) \
            '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' \
            '<p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' \
            '<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>' \
            "<a:p><a:r><a:t>#{escaped}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>"
        end

        def notes_rels_xml(slide_index)
          [
            %(#{XmlHelpers::XML_DECL}<Relationships xmlns="#{StaticParts::PKG_REL_NS}">),
            %(<Relationship Id="rId1" Type="#{XmlHelpers::REL_SLIDE}" Target="../slides/slide#{slide_index}.xml"/>),
            '</Relationships>'
          ].join
        end

        def text_xml(element, shape_id)
          valign = VALIGN_MAP[XmlHelpers.fetch(element, :valign).to_s] || 't'
          paragraphs = build_paragraphs(element)
          [
            %(<p:sp><p:nvSpPr><p:cNvPr id="#{shape_id}" name="Text #{shape_id}"/>),
            '<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>',
            "<p:spPr>#{XmlHelpers.xfrm_xml(element)}",
            '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>',
            %(<p:txBody><a:bodyPr anchor="#{valign}" wrap="square"/><a:lstStyle/>#{paragraphs}</p:txBody></p:sp>)
          ].join
        end

        def build_paragraphs(element)
          body = XmlHelpers.fetch(element, :body).to_s
          align = ALIGN_MAP[XmlHelpers.fetch(element, :align).to_s]
          p_pr = align ? %(<a:pPr algn="#{align}"/>) : ''
          r_pr = run_props_xml(element)
          body.split("\n", -1).map do |line|
            "<a:p>#{p_pr}<a:r>#{r_pr}<a:t>#{XmlHelpers.escape_xml(line)}</a:t></a:r></a:p>"
          end.join
        end

        def run_props_xml(element)
          attrs = run_attrs(element)
          children = run_children(element)
          children.empty? ? "<a:rPr#{attrs}/>" : "<a:rPr#{attrs}>#{children}</a:rPr>"
        end

        def run_attrs(element)
          parts = [' lang="en-US"']
          append_size_attr(parts, XmlHelpers.fetch(element, :fontSize))
          append_bool_attr(parts, 'b', XmlHelpers.fetch(element, :bold))
          append_bool_attr(parts, 'i', XmlHelpers.fetch(element, :italic))
          underline = XmlHelpers.fetch(element, :underline)
          parts << %( u="#{underline ? 'sng' : 'none'}") unless underline.nil?
          parts.join
        end

        def append_size_attr(parts, size)
          parts << %( sz="#{(size.to_f * 100).round}") unless size.nil?
        end

        def append_bool_attr(parts, name, val)
          parts << %( #{name}="#{val ? '1' : '0'}") unless val.nil?
        end

        def run_children(element)
          parts = []
          color = XmlHelpers.fetch(element, :color)
          if color
            hex = XmlHelpers.escape_xml(XmlHelpers.strip_hash(color))
            parts << %(<a:solidFill><a:srgbClr val="#{hex}"/></a:solidFill>)
          end
          face = XmlHelpers.fetch(element, :fontFace)
          parts << %(<a:latin typeface="#{XmlHelpers.escape_xml(face)}"/>) if face
          parts.join
        end
      end

      # DrawingML builders for shapes, images, and chart frames on a slide.
      module GraphicXml
        module_function

        def shape_xml(element, shape_id)
          prst = SlideXml::SHAPE_MAP.fetch(XmlHelpers.fetch(element, :shape).to_s)
          av_lst = shape_av_lst(element)
          fill = shape_fill_xml(element)
          line = shape_line_xml(element)
          [
            %(<p:sp><p:nvSpPr><p:cNvPr id="#{shape_id}" name="Shape #{shape_id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>),
            %(<p:spPr>#{XmlHelpers.xfrm_xml(element)}<a:prstGeom prst="#{prst}">#{av_lst}</a:prstGeom>),
            "#{fill}#{line}</p:spPr></p:sp>"
          ].join
        end

        def shape_av_lst(element)
          radius = XmlHelpers.fetch(element, :rectRadius)
          return '<a:avLst/>' unless XmlHelpers.fetch(element, :shape).to_s == 'roundedRect' && !radius.nil?

          val = (radius.to_f * 100_000).round
          %(<a:avLst><a:gd name="adj" fmla="val #{val}"/></a:avLst>)
        end

        def shape_fill_xml(element)
          fill = XmlHelpers.fetch(element, :fill)
          return '' unless fill

          %(<a:solidFill><a:srgbClr val="#{XmlHelpers.escape_xml(XmlHelpers.strip_hash(fill))}"/></a:solidFill>)
        end

        def shape_line_xml(element)
          line = XmlHelpers.fetch(element, :line)
          width = XmlHelpers.fetch(element, :lineWidth)
          return '' if line.nil? && width.nil?

          hex = XmlHelpers.escape_xml(line ? XmlHelpers.strip_hash(line) : '000000')
          emu = ((width.nil? ? 1 : width).to_f * XmlHelpers::EMU_PER_PT).round
          %(<a:ln w="#{emu}"><a:solidFill><a:srgbClr val="#{hex}"/></a:solidFill></a:ln>)
        end

        def image_xml(element, shape_id, rel_id)
          alt = XmlHelpers.escape_xml(XmlHelpers.fetch(element, :altText) || '')
          [
            %(<p:pic><p:nvPicPr><p:cNvPr id="#{shape_id}" name="Image #{shape_id}" descr="#{alt}"/>),
            '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>',
            %(<p:blipFill><a:blip r:embed="#{rel_id}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>),
            "<p:spPr>#{XmlHelpers.xfrm_xml(element)}",
            '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
          ].join
        end

        def chart_frame_xml(element, shape_id, rel_id)
          xfrm = XmlHelpers.xfrm_xml(element).sub('<a:xfrm>', '<p:xfrm>').sub('</a:xfrm>', '</p:xfrm>')
          [
            %(<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="#{shape_id}" name="Chart #{shape_id}"/>),
            "<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>#{xfrm}",
            %(<a:graphic><a:graphicData uri="#{ChartXml::CHART_NS}">),
            %(<c:chart xmlns:c="#{ChartXml::CHART_NS}" xmlns:r="#{StaticParts::REL_NS}" r:id="#{rel_id}"/>),
            '</a:graphicData></a:graphic></p:graphicFrame>'
          ].join
        end
      end
    end
  end
end
