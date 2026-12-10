package exportpptx

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"
)

const xmlHeader = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
const presentationNamespace = "http://schemas.openxmlformats.org/presentationml/2006/main"
const drawingNamespace = "http://schemas.openxmlformats.org/drawingml/2006/main"
const officeRelationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const packageRelationships = "http://schemas.openxmlformats.org/package/2006/relationships"
const chartNamespace = "http://schemas.openxmlformats.org/drawingml/2006/chart"
const typesPrefix = "application/vnd.openxmlformats-officedocument.presentationml."
const namespaces = ` xmlns:p="` + presentationNamespace + `" xmlns:a="` + drawingNamespace + `" xmlns:r="` + officeRelationships + `"`

const groupProperties = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>` +
	`<a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`
const colorMap = `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>`
const masterColors = `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>`

type relationship struct{ id, kind, target string }

func related(id, kind, target string) relationship {
	return relationship{id, officeRelationships + "/" + kind, target}
}

func relXML(relationships []relationship) string {
	var out strings.Builder
	out.WriteString(`<Relationships xmlns="` + packageRelationships + `">`)
	for _, rel := range relationships {
		fmt.Fprintf(&out, `<Relationship Id="%s" Type="%s" Target="%s"/>`, rel.id, rel.kind, rel.target)
	}
	out.WriteString(`</Relationships>`)
	return out.String()
}

func (deck *presentation) finish(input Deck, layout string) error {
	rootRels := []relationship{related("rId1", "officeDocument", "ppt/presentation.xml"),
		{"rId2", packageRelationships + "/metadata/core-properties", "docProps/core.xml"},
		related("rId3", "extended-properties", "docProps/app.xml")}
	if err := deck.addXML("_rels/.rels", "", relXML(rootRels)); err != nil {
		return err
	}
	core := `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
		`<dc:title>` + escape(input.Title) + `</dc:title><dc:subject>` + escape(input.Subject) + `</dc:subject><dc:creator>` + escape(input.Author) + `</dc:creator></cp:coreProperties>`
	if err := deck.addXML("docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml", core); err != nil {
		return err
	}
	metadata := fmt.Sprintf(`<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Molecule</Application><Slides>%d</Slides><Company>%s</Company></Properties>`, len(input.Slides), escape(input.Company))
	if err := deck.addXML("docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml", metadata); err != nil {
		return err
	}
	width, kind := 12192000, "screen16x9"
	if layout == "standard" {
		width, kind = 9144000, "screen4x3"
	}
	var presentation strings.Builder
	presentation.WriteString(`<p:presentation` + namespaces + `><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>`)
	rels := []relationship{related("rId1", "slideMaster", "slideMasters/slideMaster1.xml")}
	if deck.withNotes {
		presentation.WriteString(`<p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst>`)
		rels = append(rels, related("rId2", "notesMaster", "notesMasters/notesMaster1.xml"))
		if err := deck.notesMaster(); err != nil {
			return err
		}
	}
	presentation.WriteString(`<p:sldIdLst>`)
	for index := range input.Slides {
		id := fmt.Sprintf("rId%d", index+3)
		fmt.Fprintf(&presentation, `<p:sldId id="%d" r:id="%s"/>`, index+256, id)
		rels = append(rels, related(id, "slide", fmt.Sprintf("slides/slide%d.xml", index+1)))
	}
	fmt.Fprintf(&presentation, `</p:sldIdLst><p:sldSz cx="%d" cy="6858000" type="%s"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle/></p:presentation>`, width, kind)
	if err := deck.addXML("ppt/presentation.xml", typesPrefix+"presentation.main+xml", presentation.String()); err != nil {
		return err
	}
	if err := deck.addXML("ppt/_rels/presentation.xml.rels", "", relXML(rels)); err != nil {
		return err
	}
	if err := deck.masters(); err != nil {
		return err
	}
	return deck.contentTypes()
}

func (deck *presentation) contentTypes() error {
	var types strings.Builder
	types.WriteString(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`)
	for _, ext := range slices.Sorted(maps.Keys(rasterFormats)) {
		fmt.Fprintf(&types, `<Default Extension="%s" ContentType="%s"/>`, ext, rasterFormats[ext])
	}
	for _, part := range slices.Sorted(maps.Keys(deck.overrides)) {
		fmt.Fprintf(&types, `<Override PartName="%s" ContentType="%s"/>`, part, deck.overrides[part])
	}
	types.WriteString(`</Types>`)
	return deck.addXML("[Content_Types].xml", "", types.String())
}

func (deck *presentation) masters() error {
	master := `<p:sldMaster` + namespaces + `><p:cSld name="Molecule"><p:spTree>` + groupProperties + `</p:spTree></p:cSld>` + colorMap +
		`<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`
	if err := deck.addXML("ppt/slideMasters/slideMaster1.xml", typesPrefix+"slideMaster+xml", master); err != nil {
		return err
	}
	if err := deck.addXML("ppt/slideMasters/_rels/slideMaster1.xml.rels", "", relXML([]relationship{
		related("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"), related("rId2", "theme", "../theme/theme1.xml")})); err != nil {
		return err
	}
	layout := `<p:sldLayout` + namespaces + ` type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>` + groupProperties + `</p:spTree></p:cSld>` + masterColors + `</p:sldLayout>`
	if err := deck.addXML("ppt/slideLayouts/slideLayout1.xml", typesPrefix+"slideLayout+xml", layout); err != nil {
		return err
	}
	if err := deck.addXML("ppt/slideLayouts/_rels/slideLayout1.xml.rels", "", relXML([]relationship{related("rId1", "slideMaster", "../slideMasters/slideMaster1.xml")})); err != nil {
		return err
	}
	return deck.addXML("ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml", themeXML())
}

func themeXML() string {
	var theme strings.Builder
	theme.WriteString(`<a:theme xmlns:a="` + drawingNamespace + `" name="Molecule"><a:themeElements><a:clrScheme name="Molecule">`)
	for _, item := range []struct{ key, color string }{{"dk1", "151920"}, {"lt1", "FFFFFF"}, {"dk2", "232F43"}, {"lt2", "EFF3F9"},
		{"accent1", "2F6399"}, {"accent2", "22856B"}, {"accent3", "CB684D"}, {"accent4", "745497"}, {"accent5", "96612F"},
		{"accent6", "AA455D"}, {"hlink", "245990"}, {"folHlink", "745497"}} {
		fmt.Fprintf(&theme, `<a:%s><a:srgbClr val="%s"/></a:%s>`, item.key, item.color, item.key)
	}
	theme.WriteString(`</a:clrScheme><a:fontScheme name="Molecule"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Molecule">`)
	const tint = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>`
	theme.WriteString(`<a:fillStyleLst>` + strings.Repeat(tint, 3) + `</a:fillStyleLst><a:lnStyleLst>`)
	for _, width := range []int{9525, 25400, 38100} {
		fmt.Fprintf(&theme, `<a:ln w="%d" cap="flat" cmpd="sng" algn="ctr">%s<a:prstDash val="solid"/></a:ln>`, width, tint)
	}
	theme.WriteString(`</a:lnStyleLst><a:effectStyleLst>` + strings.Repeat(`<a:effectStyle><a:effectLst/></a:effectStyle>`, 3) +
		`</a:effectStyleLst><a:bgFillStyleLst>` + strings.Repeat(tint, 3) + `</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`)
	return theme.String()
}

func (deck *presentation) notesMaster() error {
	master := `<p:notesMaster` + namespaces + `><p:cSld><p:spTree>` + groupProperties + `</p:spTree></p:cSld>` + colorMap +
		`<p:notesStyle><a:lvl1pPr><a:defRPr sz="1200"/></a:lvl1pPr></p:notesStyle></p:notesMaster>`
	if err := deck.addXML("ppt/notesMasters/notesMaster1.xml", typesPrefix+"notesMaster+xml", master); err != nil {
		return err
	}
	return deck.addXML("ppt/notesMasters/_rels/notesMaster1.xml.rels", "", relXML([]relationship{related("rId1", "theme", "../theme/theme1.xml")}))
}

func (deck *presentation) note(index int, text string) error {
	if len(text) > 128<<10 || !validText(text) {
		return ErrDeck
	}
	content, err := textBody(Element{Body: text, FontSize: 12})
	if err != nil {
		return err
	}
	xml := `<p:notes` + namespaces + `><p:cSld><p:spTree>` + groupProperties +
		`<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>` +
		content + `</p:sp></p:spTree></p:cSld>` + masterColors + `</p:notes>`
	if err := deck.addXML(fmt.Sprintf("ppt/notesSlides/notesSlide%d.xml", index), typesPrefix+"notesSlide+xml", xml); err != nil {
		return err
	}
	return deck.addXML(fmt.Sprintf("ppt/notesSlides/_rels/notesSlide%d.xml.rels", index), "", relXML([]relationship{
		related("rId1", "notesMaster", "../notesMasters/notesMaster1.xml"), related("rId2", "slide", fmt.Sprintf("../slides/slide%d.xml", index))}))
}

func (deck *presentation) slide(ctx context.Context, index int, input Slide, options Options) error {
	if len(input.Elements) > 512 {
		return ErrDeck
	}
	var out strings.Builder
	out.WriteString(`<p:sld` + namespaces + `><p:cSld>`)
	if input.Background != "" {
		paint, err := fill(input.Background)
		if err != nil {
			return err
		}
		out.WriteString(`<p:bg><p:bgPr>` + paint + `<a:effectLst/></p:bgPr></p:bg>`)
	}
	out.WriteString(`<p:spTree>` + groupProperties)
	rels := []relationship{related("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml")}
	for offset, element := range input.Elements {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		box, err := geometry(element.Box, element.Kind == "shape" && element.Shape == "line")
		if err != nil {
			return err
		}
		id := offset + 2
		var code string
		switch element.Kind {
		case "text", "shape":
			code, err = shapeXML(element, id, box)
		case "image":
			var data []byte
			var format string
			data, format, err = imageData(ctx, element, options)
			if err == nil && (len(element.AltText) > 4096 || !validText(element.AltText)) {
				err = ErrImage
			}
			if err == nil {
				deck.mediaCount++
				name, relID := fmt.Sprintf("image%d.%s", deck.mediaCount, format), fmt.Sprintf("rId%d", len(rels)+1)
				mime := ""
				if format == "svg" {
					mime = svgMIME
				}
				err = deck.add("ppt/media/"+name, mime, data)
				rels = append(rels, related(relID, "image", "../media/"+name))
				code = imageXML(element, id, relID, box)
			}
		case "chart":
			var chart string
			var workbook []byte
			chart, workbook, err = chartXML(element)
			if err == nil {
				deck.chartCount++
				name, relID := fmt.Sprintf("chart%d.xml", deck.chartCount), fmt.Sprintf("rId%d", len(rels)+1)
				workbookName := fmt.Sprintf("chart%d.xlsx", deck.chartCount)
				if err := deck.add("ppt/embeddings/"+workbookName, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", workbook); err != nil {
					return err
				}
				if err := deck.addXML("ppt/charts/_rels/"+name+".rels", "", relXML([]relationship{related("rId1", "package", "../embeddings/"+workbookName)})); err != nil {
					return err
				}
				err = deck.addXML("ppt/charts/"+name, "application/vnd.openxmlformats-officedocument.drawingml.chart+xml", chart)
				rels = append(rels, related(relID, "chart", "../charts/"+name))
				code = chartFrame(id, relID, box)
			}
		default:
			return ErrDeck
		}
		if err != nil {
			return err
		}
		out.WriteString(code)
		if out.Len() > maxContainer-deck.bytes {
			return ErrDeck
		}
	}
	out.WriteString(`</p:spTree></p:cSld>` + masterColors + `</p:sld>`)
	if input.Notes != "" {
		deck.withNotes = true
		if err := deck.note(index, input.Notes); err != nil {
			return err
		}
		rels = append(rels, related(fmt.Sprintf("rId%d", len(rels)+1), "notesSlide", fmt.Sprintf("../notesSlides/notesSlide%d.xml", index)))
	}
	if err := deck.addXML(fmt.Sprintf("ppt/slides/slide%d.xml", index), typesPrefix+"slide+xml", out.String()); err != nil {
		return err
	}
	return deck.addXML(fmt.Sprintf("ppt/slides/_rels/slide%d.xml.rels", index), "", relXML(rels))
}
