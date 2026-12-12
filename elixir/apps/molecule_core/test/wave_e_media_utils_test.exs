defmodule Molecule.WaveEMediaUtilsTest do
  use ExUnit.Case, async: false

  alias Molecule.DocumentText.Pdfjs
  alias Molecule.Image.{Helpers, Jimp, Sharp}
  alias Molecule.MediaStreaming.Hls
  alias Molecule.Pdf.{Pdfkit, Puppeteer}
  alias Molecule.Screenshots.Puppeteer, as: ScreenshotsPuppeteer
  alias Molecule.Templating.{Handlebars, Mjml}
  alias Molecule.WebContent.Readability

  alias Molecule.Utilities.{
    AudioRender,
    CanvasRender,
    DatabaseRemote,
    ExportPptx,
    FormulaEngine,
    GitWorkspace,
    ImageCompositor,
    Imap,
    LinkPreview,
    OEmbed,
    OpenApi,
    VideoRender,
    WalletPass
  }

  setup_all do
    script = Path.expand("../../../reference/wave-e-media-utils.mjs", __DIR__)
    {raw, 0} = System.cmd("node", [script], stderr_to_stdout: false)
    {:ok, ref: Jason.decode!(raw)}
  end

  test "1-10. Document text, image (jimp/sharp), HLS, PDF (pdfkit/puppeteer), screenshots, templating (handlebars/mjml), and readability match npm",
       %{ref: ref} do
    r = ref["bonds"]

    # 1. document-text-pdfjs
    assert Pdfjs.limits() == r["pdfjs"]["limits"]

    assert_raise RuntimeError, r["pdfjs"]["pdfEmptyErr"], fn ->
      Pdfjs.extract(%{"data" => ""})
    end

    assert_raise RuntimeError, r["pdfjs"]["pdfMaxErr"], fn ->
      Pdfjs.extract(%{"data" => "%PDF-1.4"}, %{"maxPages" => 0})
    end

    # 2-3. image-jimp & image-sharp
    assert Jimp.get_supported_formats() == r["jimp"]["fmts"]

    assert_raise RuntimeError, r["jimp"]["webpErr"], fn ->
      Jimp.convert(<<1, 2, 3>>, "webp")
    end

    png_2x3 = Helpers.solid_png(2, 3)
    assert Jimp.get_metadata(png_2x3)["width"] == 2
    assert Jimp.get_metadata(png_2x3)["height"] == 3
    assert Jimp.get_metadata(Jimp.thumbnail(png_2x3, 4))["width"] == 4

    assert r["sharp"]["hasCreate"] == true
    assert Sharp.get_metadata(png_2x3)["format"] == "png"
    assert Sharp.get_metadata(Sharp.convert(png_2x3, "webp"))["format"] == "webp"

    # 4. media-streaming-hls
    m3u8 =
      Hls.generate_media_playlist(
        [
          %{"index" => 0, "duration" => 6, "uri" => "/s1/seg-000.ts"},
          %{"index" => 1, "duration" => 4.5, "uri" => "/s1/seg-001.ts"}
        ],
        %{"version" => 3, "playlistType" => "vod", "mediaSequence" => 0}
      )

    assert m3u8 == r["hls"]["m3u8"]

    master =
      Hls.generate_master_playlist([
        %{
          "profile" => "720p",
          "uri" => "/s1/720p/index.m3u8",
          "width" => 1280,
          "height" => 720,
          "bitrate" => 2_800_000
        }
      ])

    assert master == r["hls"]["master"]

    assert_raise RuntimeError, r["hls"]["badComp"], fn ->
      Hls.assert_safe_path_component!("../bad", "stream id")
    end

    assert_raise RuntimeError, r["hls"]["badIdx"], fn -> Hls.assert_segment_index!(-1) end

    # 5-6. pdf-pdfkit & pdf-puppeteer
    pdf_buf =
      Pdfkit.from_template("<h1>Hello {{user.name}}</h1>", %{"user" => %{"name" => "Ada <3>"}})

    assert String.starts_with?(pdf_buf, "%PDF-") == r["pdfkit"]["isPdf"]
    assert Pdfkit.get_page_count(pdf_buf) == r["pdfkit"]["pages"]
    merged = Pdfkit.merge([pdf_buf, pdf_buf])
    assert Pdfkit.get_page_count(merged) == r["pdfkit"]["mergedPages"]

    assert_raise ArgumentError, r["pdfPupp"]["dpiErr"], fn ->
      Puppeteer.to_images(pdf_buf, %{"dpi" => 5000})
    end

    assert_raise ArgumentError, r["pdfPupp"]["qualErr"], fn ->
      Puppeteer.to_images(pdf_buf, %{"format" => "jpeg", "quality" => 101})
    end

    assert length(Puppeteer.to_images(merged)) == 2

    # 7. screenshots-puppeteer
    assert ScreenshotsPuppeteer.limits() == r["shotPupp"]["limits"]
    assert ScreenshotsPuppeteer.image_dimensions(png_2x3) == r["shotPupp"]["dims"]

    assert_raise RuntimeError, r["shotPupp"]["bothErr"], fn ->
      ScreenshotsPuppeteer.capture(%{"url" => "https://example.com", "html" => "<p>x</p>"})
    end

    assert_raise RuntimeError, r["shotPupp"]["budgetErr"], fn ->
      ScreenshotsPuppeteer.capture(%{"html" => "<p>x</p>"}, %{
        "width" => 3840,
        "height" => 2400,
        "scale" => 3
      })
    end

    assert_raise RuntimeError, r["shotPupp"]["badUrlErr"], fn ->
      ScreenshotsPuppeteer.capture(%{"url" => "ftp://example.com/file"})
    end

    assert_raise RuntimeError, ~r/private, loopback or link-local/, fn ->
      ScreenshotsPuppeteer.capture(%{"url" => "http://127.0.0.1:8080/secret"})
    end

    # 8. templating-handlebars
    {:ok, hbs} =
      Handlebars.start_link(helpers: %{"shout" => fn s -> String.upcase(to_string(s)) end})

    Handlebars.register_partial(hbs, "greet", "Hi {{name}}")

    hbs_out =
      Handlebars.render(hbs, "{{> greet}} {{#if ok}}{{shout tag}}{{/if}} {{{raw}}}", %{
        "name" => "<b>Ada</b>",
        "ok" => true,
        "tag" => "go",
        "raw" => "<i>ok</i>"
      })

    assert hbs_out == r["hbs"]["out"]
    comp = Handlebars.compile(hbs, "Hello {{who}}")
    assert Handlebars.render_compiled(comp, %{"who" => "World"}) == r["hbs"]["compOut"]
    Agent.stop(hbs)

    # 9. templating-mjml
    {:ok, mjml} = Mjml.start_link(validation_level: "soft")

    mjml_out =
      Mjml.render(
        mjml,
        "<mjml><mj-body><mj-section><mj-column><mj-text>Hi {{name}}</mj-text></mj-column></mj-section></mj-body></mjml>",
        %{"name" => "Ada"}
      )

    assert (String.contains?(mjml_out, "<!doctype html>") and String.contains?(mjml_out, "Hi Ada")) ==
             r["mjml"]["hasHtml"]

    Agent.stop(mjml)

    # 10. web-content-readability
    assert Readability.web_content_limits() == r["readability"]["webLimits"]
    assert Readability.fetch_limits() == r["readability"]["fetchLimits"]

    read_sample =
      ~s|<html><head><title>News</title><meta name="description" content="Summary text"></head><body><article><h1>Headline</h1><p>First paragraph of readable content with enough words to score well as an article.</p><a href="/about">About Us</a></article></body></html>|

    read_res =
      Readability.extract_readable(read_sample, %{
        "baseUrl" => "https://example.com/post",
        "format" => "text",
        "includeLinks" => true
      })

    assert read_res["title"] == r["readability"]["title"]
    assert read_res["description"] == r["readability"]["desc"]
    assert hd(read_res["links"])["url"] == r["readability"]["linkUrl"]

    assert_raise RuntimeError, r["readability"]["modeErr"], fn ->
      Readability.extract(%{"html" => "<p>hi</p>"}, %{"mode" => "browser"})
    end

    assert_raise RuntimeError, r["readability"]["privErr"], fn ->
      Readability.validate_fetch!(%{"url" => "http://169.254.169.254/latest"})
    end
  end

  test "11-16. Audio/canvas/video render, export-pptx, image-compositor, and wallet-pass match published npm",
       %{ref: ref} do
    r = ref["mediaUtils"]

    # 11. audio-render
    audio_args =
      AudioRender.build_ffmpeg_args(
        %{
          "duration" => 5,
          "masterVolume" => 0.8,
          "channels" => [
            %{
              "id" => "vocals",
              "volume" => 1,
              "pan" => 0,
              "effects" => [%{"kind" => "lowpass", "params" => %{"frequency" => 8000}}],
              "clips" => [%{"audioUrl" => "/media/vox.wav", "startTime" => 0.5, "duration" => 2}]
            }
          ]
        },
        %{"format" => "mp3", "sampleRate" => 44_100, "channels" => 2, "bitrate" => "192k"},
        "/out/mix.mp3"
      )

    assert audio_args == r["audio"]["args"]

    assert_raise RuntimeError, r["audio"]["badFmt"], fn ->
      AudioRender.assert_allowed_audio_format!("ogg")
    end

    assert_raise RuntimeError, r["audio"]["badCh"], fn ->
      AudioRender.assert_safe_channel_id!("bad channel!")
    end

    # 12. canvas-render
    canvas_doc = %{
      "width" => 200,
      "height" => 100,
      "background" => "#ffffff",
      "layers" => [
        %{
          "kind" => "rect",
          "x" => 10,
          "y" => 20,
          "width" => 50,
          "height" => 30,
          "fill" => "#ff0000"
        },
        %{
          "kind" => "text",
          "x" => 15,
          "y" => 40,
          "text" => "Hi",
          "align" => "center",
          "baseline" => "middle"
        }
      ]
    }

    svg_res = CanvasRender.render_canvas_document(canvas_doc, %{"format" => "svg"})
    pdf_res = CanvasRender.render_canvas_document(canvas_doc, %{"format" => "pdf"})
    assert svg_res["contentType"] == r["canvas"]["svgCt"]
    assert String.contains?(svg_res["buffer"], "<rect") == r["canvas"]["svgHasRect"]
    assert String.starts_with?(pdf_res["buffer"], "%PDF-") == r["canvas"]["pdfIsPdf"]

    assert_raise RuntimeError, r["canvas"]["badFmt"], fn ->
      CanvasRender.render_canvas_document(canvas_doc, %{"format" => "bmp"})
    end

    # 13. export-pptx
    assert ExportPptx.sanitize_filename("Q4: Sales / Report?") == r["pptx"]["name"]

    assert ExportPptx.sniff_image_mime(<<0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0>>) ==
             r["pptx"]["mimePng"]

    assert ExportPptx.sniff_blocked_format("icns0000") == r["pptx"]["blockedIcns"]

    assert_raise RuntimeError, r["pptx"]["blockedErr"], fn ->
      ExportPptx.assert_safe_image_format!(%{"bytes" => "icns0000"})
    end

    pptx_out =
      ExportPptx.export_pptx(%{
        "title" => "Demo",
        "slides" => [
          %{
            "elements" => [
              %{"kind" => "text", "x" => 1, "y" => 1, "w" => 5, "h" => 1, "body" => "Slide 1"}
            ]
          }
        ]
      })

    assert Base.encode16(binary_part(pptx_out["buffer"], 0, 4), case: :lower) == "504b0304"
    assert pptx_out["contentType"] == r["pptx"]["ct"]

    # 14. image-compositor
    assert [
             ImageCompositor.blend_channel("normal", 100, 200),
             ImageCompositor.blend_channel("multiply", 128, 200),
             ImageCompositor.blend_channel("screen", 128, 200),
             ImageCompositor.blend_channel("overlay", 128, 200)
           ] == r["compositor"]["blend"]

    assert [
             ImageCompositor.parse_css_color("#0f8"),
             ImageCompositor.parse_css_color("rgba(10, 20, 30, 0.5)"),
             ImageCompositor.parse_css_color("transparent"),
             ImageCompositor.parse_css_color("nope")
           ] == r["compositor"]["colors"]

    assert [
             ImageCompositor.content_type_for_format("jpeg"),
             ImageCompositor.extension_for_format("jpeg")
           ] == r["compositor"]["meta"]

    # 15. video-render
    vid_args =
      VideoRender.build_ffmpeg_args(%{
        "timeline" => %{
          "resolution" => %{"width" => 1280, "height" => 720},
          "fps" => 30,
          "duration" => 4,
          "tracks" => [
            %{
              "id" => "v1",
              "kind" => "video",
              "effects" => [%{"kind" => "fade-in", "start" => 0, "duration" => 1}],
              "clips" => [
                %{
                  "id" => "c1",
                  "source" => "/media/clip.mp4",
                  "start" => 0,
                  "duration" => 4
                }
              ]
            }
          ]
        },
        "options" => %{
          "format" => "mp4",
          "codec" => "libx264",
          "outputPath" => "/out/final.mp4",
          "crf" => 23
        }
      })

    assert vid_args == r["video"]["args"]

    assert VideoRender.parse_ffmpeg_progress_seconds("frame=10 time=00:01:23.50 bitrate=100k") ==
             r["video"]["prog"]

    assert_raise RuntimeError, r["video"]["oddErr"], fn ->
      VideoRender.assert_even_dimension!(721, "timeline.height")
    end

    # 16. wallet-pass
    assert WalletPass.pkpass_content_type() == r["wallet"]["ct"]
    assert WalletPass.crc32("hello") == r["wallet"]["crc"]
    assert WalletPass.sha1_hex("hello") == r["wallet"]["sha1"]
    zip_buf = WalletPass.build_zip_buffer([{"a.txt", "hi"}])
    assert Base.encode16(binary_part(zip_buf, 0, 4), case: :lower) == r["wallet"]["zipMagic"]

    rsa_key = :public_key.generate_key({:rsa, 2048, 65_537})
    pem_entry = :public_key.pem_entry_encode(:RSAPrivateKey, rsa_key)
    priv_pem = :public_key.pem_encode([pem_entry])

    jwt =
      WalletPass.create_google_wallet_jwt(
        %{"id" => "issuer.cls1"},
        %{"id" => "issuer.obj1", "classId" => "issuer.cls1"},
        %{"clientEmail" => "svc@test.iam.gserviceaccount.com", "privateKey" => priv_pem},
        ["https://example.com"],
        "loyalty"
      )

    [h_b64, p_b64, _sig] = String.split(jwt, ".")
    assert Jason.decode!(Base.url_decode64!(h_b64, padding: false)) == r["wallet"]["gwHeader"]
    payload = Jason.decode!(Base.url_decode64!(p_b64, padding: false))
    assert payload["aud"] == r["wallet"]["gwAud"]
    assert payload["typ"] == r["wallet"]["gwTyp"]
    assert Enum.sort(Map.keys(payload["payload"])) == r["wallet"]["gwKeys"]
  end

  test "17-23. Database-remote, formula-engine, git-workspace, imap, link-preview, oembed, and openapi match npm",
       %{ref: ref} do
    r = ref["netFormulaOpenApi"]

    # 17. database-remote
    assert [
             DatabaseRemote.is_mutating?("SELECT 1"),
             DatabaseRemote.is_mutating?("-- comment\nWITH x AS (SELECT 1) SELECT * FROM x"),
             DatabaseRemote.is_mutating?("DELETE FROM users"),
             DatabaseRemote.is_mutating?("/* c */ INSERT INTO t VALUES (1)")
           ] == r["dbRemote"]["mut"]

    assert DatabaseRemote.quote_identifier(~s|my"table|) == r["dbRemote"]["quote"]

    assert_raise DatabaseRemote.RemoteDbError, r["dbRemote"]["schemeErr"], fn ->
      DatabaseRemote.server_target!("socket:///var/run/pg", "postgresql")
    end

    assert_raise DatabaseRemote.RemoteDbError, r["dbRemote"]["privErr"], fn ->
      DatabaseRemote.server_target!("postgresql://u:p@127.0.0.1:5432/db", "postgresql")
    end

    assert_raise DatabaseRemote.RemoteDbError, r["dbRemote"]["sqlNoRoots"], fn ->
      DatabaseRemote.sqlite_file_within!("/tmp/a.db", [])
    end

    # 18. formula-engine
    sh =
      FormulaEngine.new_sheet()
      |> FormulaEngine.set_value("A1", 10)
      |> FormulaEngine.set_value("A2", 20)
      |> FormulaEngine.set_value("A3", 30)
      |> FormulaEngine.set_formula("B1", "=SUM(A1:A3)")
      |> FormulaEngine.set_formula("B2", ~s|=IF(B1>50, UPPER("ok") & "!", "no")|)
      |> FormulaEngine.set_formula("B3", "=AVERAGE(A1:A3) + ROUND(3.14159, 2)")
      |> FormulaEngine.set_formula("C1", "=C2 + 1")
      |> FormulaEngine.set_formula("C2", "=C1 + 1")

    assert FormulaEngine.get_value(sh, "B1") == r["formula"]["b1"]
    assert FormulaEngine.get_value(sh, "B2") == r["formula"]["b2"]
    assert_in_delta FormulaEngine.get_value(sh, "B3"), r["formula"]["b3"], 0.0001
    assert FormulaEngine.get_value(sh, "C1")["code"] == r["formula"]["circ"]["code"]
    assert FormulaEngine.column_letters_to_index("AA") == r["formula"]["colIdx"]
    assert FormulaEngine.column_index_to_letters(26) == r["formula"]["colLet"]

    # 19. git-workspace
    assert GitWorkspace.default_skip_dirs() == r["gitWs"]["skip"]
    assert GitWorkspace.unreadable_reasons() == r["gitWs"]["reasons"]
    assert GitWorkspace.reconstruction_mismatch_kinds() == r["gitWs"]["mismatches"]

    assert GitWorkspace.verify_bundle(
             fn _args, _opts -> %{"exitCode" => 0, "stdout" => "", "stderr" => ""} end,
             "/tmp/b.bundle",
             "/tmp/g"
           )

    # 20. imap
    assert Imap.parse_headers("Subject: Hello\r\n  World\r\nReceived: a\r\nReceived: b\r\n") ==
             r["imap"]["hdrs"]

    tree = %{
      "childNodes" => [
        %{"part" => "1", "type" => "text/plain", "size" => 12},
        %{
          "part" => "2",
          "type" => "application/pdf",
          "disposition" => "attachment",
          "dispositionParameters" => %{"filename" => "inv.pdf"},
          "size" => 42
        }
      ]
    }

    flat = Imap.flatten_body_structure(tree)
    assert length(flat) == r["imap"]["flatLen"]
    assert Imap.classify_text_part(Enum.at(flat, 0)) == r["imap"]["textKind"]
    assert Imap.attachment_part?(Enum.at(flat, 1)) == r["imap"]["attFlag"]
    assert Imap.detect_has_attachments(tree) == r["imap"]["hasAtt"]

    # 21. link-preview
    assert LinkPreview.default_user_agent() == r["linkPrev"]["ua"]

    assert [
             LinkPreview.private_host?("localhost"),
             LinkPreview.private_host?("10.0.0.1"),
             LinkPreview.private_host?("172.16.5.1"),
             LinkPreview.private_host?("192.168.1.1"),
             LinkPreview.private_host?("::1"),
             LinkPreview.private_host?("example.com")
           ] == r["linkPrev"]["priv"]

    lp_html =
      ~s|<html><head><title>Fallback</title><meta property="og:title" content="OG &amp; Title"><meta name="description" content="Desc"><meta property="og:image" content="/img/card.png"><link rel="alternate" type="application/json+oembed" href="/oembed.json"></head><body></body></html>|

    assert LinkPreview.parse_html(lp_html, "https://example.com/posts/1") ==
             r["linkPrev"]["parsed"]

    # 22. oembed
    assert OEmbed.default_user_agent() == r["oembed"]["ua"]
    prov = OEmbed.find_provider("https://youtu.be/abc123")
    assert prov.name == r["oembed"]["provName"]

    assert OEmbed.build_provider_endpoint(prov, "https://youtu.be/abc123", 640, 360) ==
             r["oembed"]["endpoint"]

    assert OEmbed.sanitize_html(
             ~s|<iframe src="https://ok"></iframe><script>alert(1)</script><a href="javascript:evil()" onclick="x()">hi</a>|
           ) ==
             r["oembed"]["san"]

    # 23. openapi
    doc = OpenApi.define_open_api(%{"info" => %{"title" => "Demo API", "version" => "1.0.0"}})

    op =
      OpenApi.route_to_operation(%{
        "method" => "post",
        "path" => "/items/:id",
        "summary" => "Create item",
        "request" => %{
          "params" => %{
            "type" => "object",
            "properties" => %{"id" => %{"type" => "string", "minLength" => 2}}
          },
          "body" => %{
            "type" => "object",
            "required" => ["name"],
            "additionalProperties" => false,
            "properties" => %{
              "name" => %{"type" => "string", "minLength" => 1},
              "count" => %{"type" => "integer", "minimum" => 0}
            }
          }
        },
        "response" => %{
          "201" => %{"type" => "object", "properties" => %{"ok" => %{"type" => "boolean"}}}
        }
      })

    doc = OpenApi.add_route_to_doc(doc, %{"method" => "post", "path" => "/items/:id"}, op)
    assert doc["openapi"] == r["openapi"]["ver"]
    assert Map.keys(doc["paths"]) == r["openapi"]["pathKeys"]

    assert OpenApi.validate_request(op, %{
             "params" => %{"id" => "ab"},
             "body" => %{"name" => "pen", "count" => 3}
           })["success"] == r["openapi"]["okSuccess"]

    bad = OpenApi.validate_request(op, %{"params" => %{"id" => "a"}, "body" => %{"extra" => 1}})
    assert bad["success"] == r["openapi"]["badSuccess"]
    assert length(bad["errors"]) == r["openapi"]["badCount"]
  end
end
