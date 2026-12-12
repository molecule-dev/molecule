package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.ImagePipeline.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ImagePipelineTest {
  @Test
  void publishedPipeline() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/image-pipeline.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var ref = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var registry = new BondRegistry();
    var pipeline = new ImagePipeline(registry);
    String prompt = "mountain";
    var out = new ArrayList<Object>();
    var calls = new ArrayList<Object>();
    out.add(pipeline.runImageGeneration(new Options(prompt, null, null, null, null, null)));
    out.add(pipeline.enhancePrompt(new Enhance(prompt, null, null, null, null)));
    for (String modifier : Arrays.asList(null, "", "  ", " bold "))
      out.add(ImagePipeline.applyStyleToPrompt(prompt, modifier));
    for (String model : Arrays.asList(null, "gpt-image-1", "dall-e-3", "reverie-print", "brand"))
      for (String provider : List.of("openai", "other"))
        out.add(ImagePipeline.defaultResolveModel(model, provider));
    for (var result :
        Arrays.<List<Image>>asList(
            List.of(new Image("https://example.test/asset", null, "test")),
            List.of(new Image(null, "AQID", null)),
            List.of(),
            null)) {
      registry.bond(
          "ai-image-generation",
          (Generator)
              params -> {
                calls.add(params);
                if (result == null) throw new IllegalStateException("offline");
                return result;
              });
      out.add(
          pipeline.runImageGeneration(new Options(prompt, null, null, "brand", null, " wide ")));
    }
    for (String text : List.of(" sharp ", "", "error")) {
      new Ai(registry)
          .setProvider(
              new Ai.Provider() {
                public String name() {
                  return "fixture";
                }

                public List<Ai.Event> chat(Ai.Chat params) {
                  calls.add(params);
                  return List.of(text.equals("error") ? new Ai.Error("error") : new Ai.Text(text));
                }
              });
      out.add(pipeline.enhancePrompt(new Enhance(prompt, "missing", null, null, null)));
    }
    assertEquals(ref.required("out"), mapper.valueToTree(out));
    assertEquals(
        ref.required("calls"),
        new ObjectMapper()
            .setSerializationInclusion(
                com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
            .valueToTree(calls));
  }
}
