package exportpptx

import (
	"fmt"
	"math"
	"strings"
)

func textBody(element Element) (string, error) {
	if len(element.Body) > 128<<10 || len(element.FontFace) > 256 || !validText(element.Body) || !validText(element.FontFace) {
		return "", ErrDeck
	}
	horizontal, ok := map[string]string{"": "l", "left": "l", "center": "ctr", "right": "r", "justify": "just"}[element.Align]
	if !ok {
		return "", ErrDeck
	}
	vertical, ok := map[string]string{"": "ctr", "top": "t", "middle": "ctr", "bottom": "b"}[element.VAlign]
	if !ok {
		return "", ErrDeck
	}
	face, size, color := element.FontFace, element.FontSize, element.Color
	if size == 0 {
		size = 18
	}
	if color == "" {
		color = "000000"
	}
	if !(size >= 1 && size <= 400) {
		return "", ErrDeck
	}
	paint, err := fill(color)
	if err != nil {
		return "", err
	}
	underline := "none"
	if element.Underline {
		underline = "sng"
	}
	var font string
	if face != "" {
		font = `<a:latin typeface="` + escape(face) + `"/>`
	}
	properties := fmt.Sprintf(`<a:rPr lang="en-US" sz="%d" b="%t" i="%t" u="%s">%s%s</a:rPr>`,
		int(math.Round(size*100)), element.Bold, element.Italic, underline, paint, font)
	var out strings.Builder
	fmt.Fprintf(&out, `<p:txBody><a:bodyPr anchor="%s" wrap="square"/><a:lstStyle/>`, vertical)
	for paragraph := range strings.SplitSeq(strings.ReplaceAll(element.Body, "\r\n", "\n"), "\n") {
		fmt.Fprintf(&out, `<a:p><a:pPr algn="%s"/><a:r>%s<a:t>%s</a:t></a:r></a:p>`, horizontal, properties, escape(paragraph))
		if out.Len() > maxContainer {
			return "", ErrDeck
		}
	}
	out.WriteString(`</p:txBody>`)
	return out.String(), nil
}

func shapeXML(element Element, id int, box string) (string, error) {
	if element.Kind == "text" {
		body, err := textBody(element)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf(`<p:sp><p:nvSpPr><p:cNvPr id="%d" name="Text %d"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm>%s</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>%s</p:sp>`, id, id, box, body), nil
	}
	preset, ok := map[string]string{"rect": "rect", "roundedRect": "roundRect", "ellipse": "ellipse", "line": "line"}[element.Shape]
	if !ok {
		return "", ErrDeck
	}
	paint, err := fill(element.Fill)
	if err != nil {
		return "", err
	}
	line := element.Line
	if line == "" && element.LineWidth != 0 {
		line = "000000"
	}
	border, err := fill(line)
	if err != nil {
		return "", err
	}
	width := element.LineWidth
	if width == 0 {
		width = 1
	}
	if !(width > 0 && width <= 158) {
		return "", ErrDeck
	}
	adjustment := ""
	if element.RectRadius != nil && preset == "roundRect" {
		radius := *element.RectRadius
		if !(radius >= 0 && radius <= 1) {
			return "", ErrDeck
		}
		adjustment = fmt.Sprintf(`<a:gd name="adj" fmla="val %d"/>`, int(math.Round(radius*50000)))
	}
	return fmt.Sprintf(`<p:sp><p:nvSpPr><p:cNvPr id="%d" name="Shape %d"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm>%s</a:xfrm><a:prstGeom prst="%s"><a:avLst>%s</a:avLst></a:prstGeom>%s<a:ln w="%d">%s</a:ln></p:spPr></p:sp>`,
		id, id, box, preset, adjustment, paint, int64(math.Round(width*12700)), border), nil
}

func imageXML(element Element, id int, relationshipID, box string) string {
	return fmt.Sprintf(`<p:pic><p:nvPicPr><p:cNvPr id="%d" name="Image %d" descr="%s"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="%s"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm>%s</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`,
		id, id, escape(element.AltText), relationshipID, box)
}

func chartFrame(id int, relationshipID, box string) string {
	return fmt.Sprintf(`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="%d" name="Chart %d"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm>%s</p:xfrm><a:graphic><a:graphicData uri="%s"><c:chart xmlns:c="%s" r:id="%s"/></a:graphicData></a:graphic></p:graphicFrame>`,
		id, id, box, chartNamespace, chartNamespace, relationshipID)
}
