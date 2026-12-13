package dev.molecule;

import java.util.*;
import java.util.concurrent.atomic.AtomicLong;

public final class BrokerTranslation implements Translation {
  private final Broker broker;
  private final AtomicLong sent = new AtomicLong();

  public BrokerTranslation(Broker broker) {
    this.broker = broker;
  }

  @Override
  public String name() {
    return "molecule";
  }

  @Override
  public Result translate(Params params) {
    if (!broker.hasKey())
      throw new Broker.Failure(
          "MOLECULE_API_KEY is not set — create a project key with `mlcl apikey create` and put it in .env.",
          401,
          "aiTranslationMolecule.error.missingKey");
    var body = new LinkedHashMap<String, Object>();
    body.put("text", params.scalar() ? params.text().getFirst() : params.text());
    body.put("targetLang", params.targetLang());
    if (params.sourceLang() != null && !params.sourceLang().isEmpty())
      body.put("sourceLang", params.sourceLang());
    if (!params.protect().isEmpty()) body.put("protect", params.protect());
    if (params.context() != null && !params.context().isEmpty())
      body.put("context", params.context());
    var response = broker.post("ai-translation", "translation/translate", body, 120000);
    sent.addAndGet(params.text().stream().mapToLong(String::length).sum());
    return Broker.decode(response, Result.class);
  }

  @Override
  public List<Language> getSupportedLanguages(String type) {
    return LlmTranslation.languageList("hosted");
  }

  @Override
  public Usage getUsage() {
    return new Usage(sent.get(), Double.POSITIVE_INFINITY);
  }
}
