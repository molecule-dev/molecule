# frozen_string_literal: true

module Molecule
  module Utilities
    module ExportPptx
      # Core XML primitives and unit conversions for OOXML generation.
      module XmlHelpers
        EMU_PER_INCH = 914_400
        EMU_PER_PT = 12_700
        XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

        REL_OFFICE_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument'
        REL_CORE_PROPS = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties'
        REL_EXT_PROPS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties'
        REL_SLIDE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide'
        REL_MASTER = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster'
        REL_LAYOUT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout'
        REL_THEME = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme'
        REL_IMAGE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'
        REL_CHART = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart'
        REL_NOTES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide'

        module_function

        def escape_xml(value)
          value.to_s.gsub('&', '&amp;').gsub('<', '&lt;').gsub('>', '&gt;')
               .gsub('"', '&quot;').gsub("'", '&apos;')
        end

        def to_emu(inches)
          (inches.to_f * EMU_PER_INCH).round
        end

        def strip_hash(color)
          str = color.to_s
          str.start_with?('#') ? str[1..] : str
        end

        def fetch(hash, key)
          return nil unless hash.is_a?(Hash)

          hash.key?(key) ? hash[key] : hash[key.to_s]
        end

        def xfrm_xml(box)
          pos = %(<a:off x="#{to_emu(fetch(box, :x))}" y="#{to_emu(fetch(box, :y))}"/>)
          ext = %(<a:ext cx="#{to_emu(fetch(box, :w))}" cy="#{to_emu(fetch(box, :h))}"/>)
          "<a:xfrm>#{pos}#{ext}</a:xfrm>"
        end
      end

      # Package-level OOXML parts (presentation, metadata, content types).
      module PackageXml
        MEDIA_CONTENT_TYPES = {
          'png' => 'image/png', 'jpeg' => 'image/jpeg', 'jpg' => 'image/jpeg',
          'gif' => 'image/gif', 'webp' => 'image/webp', 'bmp' => 'image/bmp',
          'svg' => 'image/svg+xml'
        }.freeze

        module_function

        def root_rels_xml
          [
            XmlHelpers::XML_DECL,
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
            %(<Relationship Id="rId1" Type="#{XmlHelpers::REL_OFFICE_DOC}" Target="ppt/presentation.xml"/>),
            %(<Relationship Id="rId2" Type="#{XmlHelpers::REL_CORE_PROPS}" Target="docProps/core.xml"/>),
            %(<Relationship Id="rId3" Type="#{XmlHelpers::REL_EXT_PROPS}" Target="docProps/app.xml"/>),
            '</Relationships>'
          ].join
        end

        def core_props_xml(deck)
          title = XmlHelpers.escape_xml(XmlHelpers.fetch(deck, :title) || '')
          author = XmlHelpers.escape_xml(XmlHelpers.fetch(deck, :author) || '')
          subject = XmlHelpers.escape_xml(XmlHelpers.fetch(deck, :subject) || '')
          "#{XmlHelpers::XML_DECL}" \
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/' \
            'core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">' \
            "<dc:title>#{title}</dc:title><dc:creator>#{author}</dc:creator>" \
            "<dc:subject>#{subject}</dc:subject></cp:coreProperties>"
        end

        def app_props_xml(deck, slide_count)
          company = XmlHelpers.escape_xml(XmlHelpers.fetch(deck, :company) || '')
          "#{XmlHelpers::XML_DECL}" \
            '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' \
            "<Slides>#{slide_count}</Slides><Company>#{company}</Company></Properties>"
        end

        def presentation_xml(slide_count, layout)
          size = layout == 'standard' ? 'cx="9144000" cy="6858000" type="screen4x3"' : 'cx="12192000" cy="6858000"'
          ids = (1..slide_count).map { |idx| %(<p:sldId id="#{255 + idx}" r:id="rId#{idx + 1}"/>) }.join
          [
            XmlHelpers::XML_DECL,
            '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ',
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
            '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>',
            %(<p:sldIdLst>#{ids}</p:sldIdLst><p:sldSz #{size}/><p:notesSz cx="6858000" cy="9144000"/>),
            '</p:presentation>'
          ].join
        end

        def presentation_rels_xml(slide_count)
          slides = (1..slide_count).map do |idx|
            %(<Relationship Id="rId#{idx + 1}" Type="#{XmlHelpers::REL_SLIDE}" Target="slides/slide#{idx}.xml"/>)
          end.join
          [
            XmlHelpers::XML_DECL,
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
            %(<Relationship Id="rId1" Type="#{XmlHelpers::REL_MASTER}" Target="slideMasters/slideMaster1.xml"/>),
            "#{slides}</Relationships>"
          ].join
        end

        def content_types_xml(slide_count, note_indices, chart_count, media_exts)
          defaults = default_types_xml(media_exts)
          overrides = override_types_xml(slide_count, note_indices, chart_count)
          "#{XmlHelpers::XML_DECL}" \
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' \
            "#{defaults}#{overrides}</Types>"
        end

        def default_types_xml(media_exts)
          base = '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' \
                 '<Default Extension="xml" ContentType="application/xml"/>'
          media = media_exts.uniq.filter_map do |ext|
            ct = MEDIA_CONTENT_TYPES[ext]
            %(<Default Extension="#{ext}" ContentType="#{ct}"/>) if ct
          end.join
          base + media
        end

        def override_types_xml(slide_count, note_indices, chart_count)
          (static_overrides + slide_overrides(slide_count) +
            note_overrides(note_indices) + chart_overrides(chart_count)).join
        end

        def static_overrides
          [
            override('/ppt/presentation.xml', 'presentationml.presentation.main+xml'),
            override('/ppt/slideMasters/slideMaster1.xml', 'presentationml.slideMaster+xml'),
            override('/ppt/slideLayouts/slideLayout1.xml', 'presentationml.slideLayout+xml'),
            override('/ppt/theme/theme1.xml', 'drawingml.theme+xml'),
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.' \
            'core-properties+xml"/>',
            override('/docProps/app.xml', 'extended-properties+xml')
          ]
        end

        def slide_overrides(count)
          (1..count).map { |idx| override("/ppt/slides/slide#{idx}.xml", 'presentationml.slide+xml') }
        end

        def note_overrides(indices)
          indices.map { |idx| override("/ppt/notesSlides/notesSlide#{idx}.xml", 'presentationml.notesSlide+xml') }
        end

        def chart_overrides(count)
          (1..count).map { |idx| override("/ppt/charts/chart#{idx}.xml", 'drawingml.chart+xml') }
        end

        def override(part, suffix)
          %(<Override PartName="#{part}" ContentType="application/vnd.openxmlformats-officedocument.#{suffix}"/>)
        end
      end

      # Minimal master, layout, and theme XML parts required by PPTX viewers.
      module StaticParts
        XML_DECL = XmlHelpers::XML_DECL
        PML_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
        DML_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
        REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
        PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

        module_function

        def entries
          [
            { name: 'ppt/slideMasters/slideMaster1.xml', data: slide_master_xml },
            { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: slide_master_rels_xml },
            { name: 'ppt/slideLayouts/slideLayout1.xml', data: slide_layout_xml },
            { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: slide_layout_rels_xml },
            { name: 'ppt/theme/theme1.xml', data: theme_xml }
          ]
        end

        def slide_master_xml
          %(#{XML_DECL}<p:sldMaster xmlns:p="#{PML_NS}" xmlns:a="#{DML_NS}" xmlns:r="#{REL_NS}">) \
            '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' \
            '<p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" ' \
            'accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" ' \
            'accent6="accent6" hlink="hlink" folHlink="folHlink"/>' \
            '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>'
        end

        def slide_master_rels_xml
          [
            %(#{XML_DECL}<Relationships xmlns="#{PKG_REL_NS}">),
            %(<Relationship Id="rId1" Type="#{XmlHelpers::REL_LAYOUT}" Target="../slideLayouts/slideLayout1.xml"/>),
            %(<Relationship Id="rId2" Type="#{XmlHelpers::REL_THEME}" Target="../theme/theme1.xml"/>),
            '</Relationships>'
          ].join
        end

        def slide_layout_xml
          %(#{XML_DECL}<p:sldLayout xmlns:p="#{PML_NS}" xmlns:a="#{DML_NS}" type="blank">) \
            '<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/>' \
            '<p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>'
        end

        def slide_layout_rels_xml
          [
            %(#{XML_DECL}<Relationships xmlns="#{PKG_REL_NS}">),
            %(<Relationship Id="rId1" Type="#{XmlHelpers::REL_MASTER}" Target="../slideMasters/slideMaster1.xml"/>),
            '</Relationships>'
          ].join
        end

        def theme_xml
          %(#{XML_DECL}<a:theme xmlns:a="#{DML_NS}" name="Office Theme"><a:themeElements>) \
            "#{theme_colors_xml}#{theme_fonts_and_fmt_xml}</a:themeElements></a:theme>"
        end

        def theme_colors_xml
          '<a:clrScheme name="Office"><a:dk1><a:srgbClr val="000000"/></a:dk1>' \
            '<a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2>' \
            '<a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4F81BD"/></a:accent1>' \
            '<a:accent2><a:srgbClr val="C0504D"/></a:accent2><a:accent3><a:srgbClr val="9BBB59"/></a:accent3>' \
            '<a:accent4><a:srgbClr val="8064A2"/></a:accent4><a:accent5><a:srgbClr val="4BACC6"/></a:accent5>' \
            '<a:accent6><a:srgbClr val="F79646"/></a:accent6><a:hlink><a:srgbClr val="0000FF"/></a:hlink>' \
            '<a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>'
        end

        def theme_fonts_and_fmt_xml
          '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont>' \
            '<a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme>' \
            '<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' \
            '</a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' \
            '</a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' \
            '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>'
        end
      end
    end
  end
end
