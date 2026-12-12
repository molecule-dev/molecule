package dev.molecule;

import static dev.molecule.Broker.*;

import java.util.*;

public final class BrokerDocuments implements DocumentText.Extractor, Ocr.Provider {
  private final Broker broker;

  public BrokerDocuments(Broker broker) {
    this.broker = broker;
  }

  public String name() {
    return "molecule";
  }

  private void require(String label) {
    if (!broker.hasKey())
      throw new Failure(
          "Set MOLECULE_API_KEY to use hosted " + label + ".",
          401,
          "hostedServices.error.tokenInvalid");
  }

  public Ocr.Result recognize(Ocr.Input input, Ocr.Options options) {
    if (input.data().length > limit("ocr", "maxImageBytes"))
      throw large("The image is " + input.data().length + " bytes. " + hint("ocr", 413));
    require("ocr");
    var request = new LinkedHashMap<String, Object>();
    request.put("image", Base64.getEncoder().encodeToString(input.data()));
    request.put("mimeType", input.mimeType());
    if (options != null && options.language() != null && !options.language().isEmpty())
      request.put("language", options.language());
    var result = broker.post("ocr", "ocr/recognize", request, 60000);
    if (!result.isObject())
      throw new Failure(
          "The hosted ocr response must be an object.", 502, "hostedServices.error.upstreamFailed");
    if (!result.path("text").isTextual() || !result.path("pages").isArray())
      throw new Failure(
          "The service returned an invalid OCR result.",
          502,
          "hostedServices.error.invalidResponse");
    return decode(result, Ocr.Result.class);
  }

  public DocumentText.Result extract(DocumentText.Input input, DocumentText.Options options) {
    if (input == null || input.data() == null || input.data().length == 0)
      throw invalid("\"data\" must be non-empty PDF bytes.");
    int max = limit("document-text", "maxPdfBytes"),
        password = limit("document-text", "maxPasswordChars"),
        pages = limit("document-text", "maxPages");
    if (input.data().length > max)
      throw large("The document is " + input.data().length + " bytes; the limit is " + max + ".");
    var body = new LinkedHashMap<String, Object>();
    body.put("pdf", Base64.getEncoder().encodeToString(input.data()));
    var opt = new LinkedHashMap<String, Object>();
    if (input.password() != null) {
      if (input.password().isEmpty())
        throw invalid("\"password\" must be non-empty text when given.");
      if (input.password().length() > password)
        throw invalid(
            "\"password\" is "
                + input.password().length()
                + " characters; the limit is "
                + password
                + ".");
      opt.put("password", input.password());
    }
    if (options != null) {
      if (options.maxPages() != null) {
        if (options.maxPages() < 1 || options.maxPages() > pages)
          throw invalid("\"options.maxPages\" must be an integer from 1 to " + pages + ".");
        opt.put("maxPages", options.maxPages());
      }
      if (options.includePages() != null) opt.put("includePages", options.includePages());
    }
    if (!opt.isEmpty()) body.put("options", opt);
    require("pdf");
    var result = broker.post("document-text", "pdf/to-text", body, 60000);
    if (!result.isObject())
      throw new Failure(
          "The hosted pdf response must be an object.", 502, "hostedServices.error.upstreamFailed");
    var count = result.path("pageCount");
    if (!result.path("text").isTextual()
        || !count.isNumber()
        || count.doubleValue() != count.intValue())
      throw new Failure(
          "The service returned no extracted text.", 502, "hostedServices.error.upstreamFailed");
    return decode(result, DocumentText.Result.class);
  }
}
