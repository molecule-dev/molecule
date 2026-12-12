"""Generate native interfaces and facades only for direct TypeScript provider delegates."""
import argparse
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
PACKAGES = """
templating encryption geolocation pdf multi-tenancy cron import-export
agent-transcript audit compliance crypto-prices document-text drug-database
equity-prices feature-flags flights fx-rates hotels media-streaming nutrition-database
oauth-client permissions reporting screenshots search text-provenance travel weather
web-content workflow sms external-auth esign video-meetings video-rooms shipping calendar kyc notification-center sitemap webhook two-factor scheduler
""".split()


def pascal(word):
    return "".join(piece[0].upper() + piece[1:] for piece in word.split("-"))


def mapped(value):
    if value.startswith("Promise<"):
        result = mapped(value[8:-1])
        return "Task" if result == "void" else f"Task<{result}>"
    if value.endswith("[]"):
        return mapped(value[:-2]) + "[]"
    if value.endswith(" | null"):
        return mapped(value[:-7]) + "?"
    return {"void":"void","boolean":"bool","string":"string","Buffer":"byte[]",
            "ScheduledTask":"ScheduledTask","TenancyRequestHandler":"HttpMiddleware",
            "Buffer | ReadableStream":"Stream","CronHandler":"Func<Task>","TemplateHelper":"TemplateHelper","CompiledTemplate":"CompiledTemplate","number":"double","CoinId":"string","CurrencyCode":"string",
            "VsCurrency":"string","OfferId":"string","Date":"DateTimeOffset"}.get(value,"JsonElement")


def render(package):
    source = (ROOT.parent / "packages/api/core" / package / "src/provider.ts").read_text()
    if package in {"webhook","sms","external-auth","esign","video-meetings","video-rooms","shipping","calendar","kyc","notification-center"}:
        folder = ROOT.parent / "packages/api/core" / package / "src"
        source = "\n".join(p.read_text() for p in sorted(folder.glob("*.ts"))
                           if p.name not in {"index.ts","types.ts","browser-guard.ts"})
    optional = "export const getOptionalProvider =" in source
    required = "expectBond(BOND_TYPE)" in source
    category = re.search(r"const BOND_TYPE = '([^']+)'",source)[1]
    error = f"No '{category}' provider bonded. Bond one first using bond('{category}', provider)." if package in {"external-auth","two-factor"} else re.search(r"""defaultValue:\s*['"](.+?)['"],\s*\n""",source)[1]
    name = pascal(package)
    provider = f"I{name}Provider"
    methods = []
    facade = [f"  public {provider}? GetOptionalProvider() => OptionalProvider();"] if optional else []
    guard = ""
    if package == "external-auth":
        match = re.search(r"if \(!hasProvider\(\)\) \{\s*throw new Error\(\s*'([^']+)',\s*\)\s*\}",source)
        if not match:
            raise ValueError("Unexpected external authentication guard")
        guard = f"HasProvider() ? GetProvider() : throw new InvalidOperationException({json.dumps(match[1],ensure_ascii=False)})"
        source = source.replace(match[0],"")
    receiver = f"({guard})" if guard else "GetProvider()"
    if package == "two-factor":
        source = re.sub(r"=>\s*getProvider\(\)\.(\w+\([^)]*\))", r"=> { return getProvider().\1 }", source)
    if package == "cron":
        source = source.replace("handler: () => Promise<void>", "handler: CronHandler").replace("await getProvider().close?.()", "return getProvider().close()")
    unsupported = {}
    def capability(match):
        method, error = match.groups()
        unsupported[method] = error
        return f"return getProvider().{method}("
    source = re.sub(r"const provider = getProvider\(\)\s*if \(!provider\.(\w+)\) \{\s*throw new Error\(\s*t\('[^']+', undefined, \{\s*defaultValue: '([^']+)',\s*\}\),\s*\)\s*\}\s*return provider\.\1\(",capability,source)
    calls = re.findall(r"export const (\w+) = (?:async )?\(([^)]*)\): ([^\n]+?) => \{\s*(?:return )?getProvider\(\)\.(\w+)\(([^)]*)\)\s*\}",source)
    if not calls or len(calls)+3+int(optional) != len(re.findall(r"^export (?!type |interface )",source,re.M)):
        raise ValueError(f"{package} has a new export or non-delegating behavior")
    for method, params, result, target, args in calls:
        parameters = []
        arguments = [v.strip() for v in args.split(",") if v.strip()]
        for arg in arguments:
            m = re.search(r"(?:^|,)\s*"+re.escape(arg)+r"(\??):\s*(.+?)(?=,\s*\w+\??:|,?\s*$)",params,re.S)
            default_object=m[2].strip().endswith(" = {}")
            typ = mapped(m[2].strip().removesuffix(" = {}"))
            if package == "templating" and typ == "JsonElement" and arg == "options":
                typ = "TemplateOptions"
            if default_object:
                arguments[arguments.index(arg)] += " ?? JsonSerializer.SerializeToElement(new { })"
            parameters.append(f"{typ}? @{arg} = null" if m[1] or default_object else f"{typ} @{arg}")
        signature = ", ".join(parameters)
        passed = ", ".join("@"+arg for arg in arguments)
        fallback = f" => throw new NotSupportedException({json.dumps(unsupported[target])})" if target in unsupported else ""
        if package == "cron" and target == "close":
            fallback = " => Task.CompletedTask"
        methods.append(f"  {mapped(result)} {pascal(target)}({signature}){fallback};")
        facade.extend([f'  [PublishedExport("{method}")]',f'  public {mapped(result)} {pascal(method)}({signature}) => {receiver}.{pascal(target)}({passed});'])
    flag = "" if required else ", false"
    return "\n".join([
        f"public interface {provider}", "{", *methods, "}", "",
        f'[PublishedPackage("@molecule/api-{package}")]',
        f'public sealed class {name}Api(Bonds registry) : ProviderFacade<{provider}>(',
        f'    registry, "{category}", {json.dumps(error,ensure_ascii=False)}{flag})',
        "{", *facade, "}", ""
    ])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check",action="store_true")
    args = parser.parse_args()
    target = ROOT / "Molecule.Core/Delegates.g.cs"
    data = """// <auto-generated by scripts/sync-providers.py>
#nullable enable
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Molecule.Core.Delegates;

""" + "\n".join(render(package) for package in PACKAGES)
    data += "\ninternal static class FacadeRegistration\n{\n  internal static void AddFacades(IServiceCollection services)\n  {\n"
    data += "".join(f"    services.AddSingleton<{pascal(package)}Api>();\n" for package in PACKAGES)
    data += "  }\n}\n"
    if args.check:
        if target.read_text() != data:
            parser.error("Stale provider interfaces. Regenerate with scripts/sync-providers.py")
    else:
        target.write_text(data)


if __name__ == "__main__":
    main()
