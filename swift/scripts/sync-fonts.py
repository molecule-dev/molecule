"""Bundle native faces and license notices from the same packages as the web renderer."""
import argparse
import json
from pathlib import Path
import re
import struct
import zlib

root = Path(__file__).resolve().parents[1]
src = root.parent / "packages/app/bonds/fonts"
dest = root / "Sources/MoleculeCore/Resources/Fonts"


def unpack_woff(data):
    """Reassemble the original sfnt with aligned tables and a fresh checksum."""
    magic, flavor, _, count = struct.unpack_from(">4s4sIH", data)
    assert magic == b"wOFF" and count > 0
    power = count.bit_length() - 1
    stride = 16 << power
    directory = bytearray(struct.pack(">4s4H", flavor, count, stride, power, 16 * count - stride))
    body = bytearray()
    for i in range(count):
        tag, start, size, length, checksum = struct.unpack_from(">4s4I", data, 44 + 20 * i)
        table = data[start:start + size]
        if size < length:
            table = zlib.decompress(table)
        assert len(table) == length
        offset = 12 + count * 16 + len(body)
        directory.extend(struct.pack(">4s3I", tag, checksum, offset, length))
        if tag == b"head":
            adjustment = offset + 8
        body.extend(table + bytes(-length % 4))
    font = directory + body
    struct.pack_into(">I", font, adjustment, 0)
    total = sum(v for v, in struct.iter_unpack(">I", font))
    struct.pack_into(">I", font, adjustment, (0xB1B0AFBA - total) & 0xFFFFFFFF)
    return bytes(font)


def collect():
    assets = {}
    catalog = []
    for package in sorted(src.iterdir()):
        if not (package / "src/provider.ts").is_file():
            continue
        key = package.name
        provider = (package / "src/provider.ts").read_text()
        family = re.search(r"family: '([^']+)'", provider)[1]
        role = re.search(r"role: '([^']+)'", provider)[1]
        faces = {}
        for folder in ["fonts", "font-sources"]:
            for path in (package / folder).glob("*.ttf"):
                faces[path.name] = path.read_bytes()
        glyphs = {}
        if key == "ionicons":
            faces["Ionicons.ttf"] = unpack_woff((package / "font-sources/ionicons.woff").read_bytes())
            text = (package / "src/utility-css.ts").read_text()
            for name, value in re.findall(r'\.(ion-[\w-]+):before\s*{\s*content:\s*"\\\\(\w+)"', text):
                glyphs[name] = int(value, 16)
        if key == "material-symbols":
            text = (package / "src/glyphs.data.ts").read_text().split("GLYPH_ENTRIES =")[1]
            for name, value in re.findall(r"([\w-]+):([0-9a-f]+)", text):
                glyphs[name] = int(value, 16)
        if key != "system":
            notices = list((package / "fonts").glob("*.txt")) or [package / "LICENSE"]
            for notice in notices:
                assets[f"{key}/{notice.name}"] = ("\n".join(
                    line.rstrip() for line in notice.read_text().splitlines()
                ).strip() + "\n").encode()
            assert faces, key
        for name, data in faces.items():
            assets[f"{key}/{name}"] = data
        catalog.append(dict(id=key, family=family, role=role, files=sorted(faces), glyphs=glyphs))
    assets["catalog.json"] = (json.dumps(catalog, indent=2, sort_keys=True) + "\n").encode()
    return assets


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    assets = collect()
    for name, data in assets.items():
        path = dest / name
        if args.check:
            actual = path.read_bytes() if path.exists() else None
            if name == "catalog.json" and actual and json.loads(actual) == json.loads(data):
                continue
            if actual != data:
                raise SystemExit(f"Outdated native font resource {name}")
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
    for path in dest.rglob("*"):
        if path.is_file() and str(path.relative_to(dest)) not in assets:
            raise SystemExit(f"Remove obsolete native font resource {path}")
