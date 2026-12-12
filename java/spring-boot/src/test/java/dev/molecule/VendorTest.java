package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.io.IOException;
import java.net.URI;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

/** Explicitly opted-in, read-only authenticated calls. No prompts, mail, or account changes. */
@EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_VENDOR_LIVE", matches = "true")
class VendorTest {
  private static void verify(String key, String endpoint, String field) throws IOException {
    var secret = System.getenv(key);
    assertTrue(secret != null && !secret.isBlank(), key + " required");
    var result = RemoteBonds.http().request(URI.create(endpoint), secret, null);
    var items = result.required(field);
    assertTrue(items.isArray() && !items.isEmpty(), "Empty vendor response");
    for (var item : items) {
      var id = field.equals("data") ? item.required("id") : item;
      assertTrue(id.isTextual() && !id.textValue().isBlank(), "Missing vendor identifier");
    }
  }

  @Test
  void openAiModels() throws IOException {
    verify("OPENAI_API_KEY", "https://api.openai.com/v1/models", "data");
  }

  @Test
  void deepSeekModels() throws IOException {
    verify("DEEPSEEK_API_KEY", "https://api.deepseek.com/models", "data");
  }

  @Test
  void sendGridScopes() throws IOException {
    verify("SENDGRID_API_KEY", "https://api.sendgrid.com/v3/scopes", "scopes");
  }

  @Test
  void moonshotModels() throws IOException {
    verify("MOONSHOT_API_KEY", "https://api.moonshot.ai/v1/models", "data");
  }

  @Test
  void xaiModels() throws IOException {
    verify("XAI_API_KEY", "https://api.x.ai/v1/models", "data");
  }

  @Test
  void alibabaModels() throws IOException {
    verify(
        "DASHSCOPE_API_KEY", "https://dashscope-us.aliyuncs.com/compatible-mode/v1/models", "data");
  }

  @Test
  void minimaxModels() throws IOException {
    verify("MINIMAX_API_KEY", "https://api.minimax.io/v1/models", "data");
  }

  @Test
  void zhipuModels() throws IOException {
    verify("ZHIPU_API_KEY", "https://api.z.ai/api/paas/v4/models", "data");
  }
}
