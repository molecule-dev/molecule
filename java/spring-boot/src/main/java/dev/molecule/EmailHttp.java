package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.molecule.Emails.*;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.function.Function;

public final class EmailHttp implements RemoteBonds.Emails {
  public static final class ResendApiError extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    public final int status;
    public final String code;
    public final transient Object body;

    public ResendApiError(String message, int status, String code, Object body) {
      super(message);
      this.status = status;
      this.code = code;
      this.body = body;
    }
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private final boolean resend;
  private final Function<String, String> setting;
  private final Http http;

  public EmailHttp(String name, Function<String, String> setting, BondRegistry registry) {
    if (!Set.of("resend", "sendgrid").contains(name))
      throw new IllegalArgumentException("Unknown emails bond");
    this.resend = name.equals("resend");
    this.setting = setting;
    this.http = new Http(registry);
  }

  private static boolean has(String value) {
    return value != null && !value.isEmpty();
  }

  private static boolean line(String text) {
    return text != null && (text.indexOf('\n') >= 0 || text.indexOf('\r') >= 0);
  }

  private JsonNode address(Address a) throws IOException {
    if (a == null || a.address() == null) throw new IOException("Missing email address");
    if (line(a.address()) || !resend && line(a.name()))
      throw new IOException(
          resend
              ? "Email addresses and subjects must fit on one line"
              : "Email addresses must fit on one line");
    if (!resend) {
      var obj = JSON.createObjectNode().put("email", a.address());
      if (has(a.name())) obj.put("name", a.name());
      return obj;
    }
    var name = Objects.toString(a.name(), "").replaceAll("[\\r\\n]+", " ").strip();
    if (!name.isEmpty() && !name.matches("[A-Za-z0-9 !#$%&'*+/=?^_`{|}~.\\-]*"))
      name = "\"" + name.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    return JSON.getNodeFactory()
        .textNode(name.isEmpty() ? a.address() : name + " <" + a.address() + ">");
  }

  private void recipients(ObjectNode node, String key, List<Address> values) throws IOException {
    if (values == null || values.isEmpty()) return;
    var arr = node.putArray(key);
    for (var address : values) arr.add(address(address));
  }

  private ObjectNode build(Message m) throws IOException {
    if (line(m.subject()))
      throw new IOException(
          resend
              ? "Email addresses and subjects must fit on one line"
              : "Email subjects must fit on one line");
    var body = JSON.createObjectNode().put("subject", m.subject());
    var from = m.from();
    if (resend && (from == null || from.address() == null || from.address().isBlank())) {
      var fallback = setting.apply("RESEND_FROM");
      if (fallback == null || fallback.isBlank()) throw new IOException("Missing RESEND_FROM");
      from = new Address(null, fallback.strip());
    }
    body.set("from", address(from));
    var group = resend ? body : body.putArray("personalizations").addObject();
    recipients(group, "to", m.to());
    recipients(group, "cc", m.cc());
    recipients(group, "bcc", m.bcc());
    if (m.replyTo() != null) body.set("reply_to", address(m.replyTo()));
    if (resend) {
      if (has(m.text())) body.put("text", m.text());
      if (has(m.html())) body.put("html", m.html());
    } else {
      if (!has(m.text()) && !has(m.html()))
        throw new IOException("SendGrid messages require text or HTML content");
      var parts = body.putArray("content");
      if (has(m.text())) parts.addObject().put("type", "text/plain").put("value", m.text());
      if (has(m.html())) parts.addObject().put("type", "text/html").put("value", m.html());
      if ("true".equals(setting.apply("SENDGRID_TEST_MODE")))
        body.putObject("mail_settings").putObject("sandbox_mode").put("enable", true);
    }
    if (m.attachments() != null)
      for (var a : m.attachments()) {
        if (!(a.content() instanceof ByteArrayInputStream))
          throw new IOException(
              "Stream attachments are not supported by the "
                  + (resend ? "Resend" : "SendGrid")
                  + " provider");
        var part =
            body.withArray("attachments")
                .addObject()
                .put("filename", a.filename())
                .put("content", Base64.getEncoder().encodeToString(a.content().readAllBytes()));
        if (has(a.contentType())) part.put(resend ? "content_type" : "type", a.contentType());
        if (has(a.cid())) part.put(resend ? "content_id" : "contentId", a.cid());
        if (!resend) part.put("disposition", has(a.cid()) ? "inline" : "attachment");
      }
    return body;
  }

  @Override
  public String sendMail(RemoteBonds.Email mail) throws IOException {
    return sendMail(new Message(mail.from(), mail.to(), mail.subject(), mail.text())).messageId();
  }

  @Override
  public Result sendMail(Message m) throws IOException {
    String prefix = resend ? "RESEND" : "SENDGRID";
    String key = setting.apply(prefix + "_API_KEY");
    if (!has(key) || !key.matches("[!-~]+"))
      throw new IOException("Missing or invalid " + prefix + "_API_KEY");
    var body = build(m);
    String base = setting.apply(prefix + "_BASE_URL");
    if (!has(base)) base = resend ? "https://api.resend.com" : "https://api.sendgrid.com";
    var uri = URI.create(base);
    if (uri.getHost() == null
        || uri.getRawUserInfo() != null
        || uri.getQuery() != null
        || uri.getFragment() != null
        || !("https".equals(uri.getScheme())
            || "http".equals(uri.getScheme())
                && Set.of("127.0.0.1", "[::1]").contains(uri.getHost())))
      throw new IOException("Invalid email service endpoint");
    String url = base.replaceAll("/+$", "") + (resend ? "/emails" : "/v3/mail/send");
    Http.Response response;
    try {
      response =
          http.post(
              url,
              body,
              Map.of(
                  "headers",
                  Map.of("Content-Type", "application/json", "Authorization", "Bearer " + key),
                  "redirect",
                  "manual",
                  "timeout",
                  15000,
                  "maxResponseBytes",
                  1048576,
                  "maxErrorBytes",
                  4096));
    } catch (Http.Failure failure) {
      if (failure.response == null) throw new IOException("Email service unavailable");
      response = failure.response;
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
      throw new IOException("Email request interrupted");
    }
    if (response.status() < 200 || response.status() > 299) {
      if (resend) {
        JsonNode err = JSON.valueToTree(response.data());
        String msg =
            err.path("message").isTextual()
                ? err.path("message").asText()
                : "Provider returned HTTP " + response.status();
        String code = err.path("name").isTextual() ? err.path("name").asText() : null;
        throw new ResendApiError(msg, response.status(), code, response.data());
      }
      throw new IOException("Provider returned HTTP " + response.status());
    }
    JsonNode data = JSON.valueToTree(response.data());
    var id =
        resend
            ? data.path("id").textValue()
            : response.headers().entrySet().stream()
                .filter(e -> "x-message-id".equalsIgnoreCase(e.getKey()))
                .map(Map.Entry::getValue)
                .findFirst()
                .orElse(null);
    return new Result(
        m.to().stream().map(Address::address).toList(),
        List.of(),
        id,
        Integer.toString(response.status()));
  }
}
