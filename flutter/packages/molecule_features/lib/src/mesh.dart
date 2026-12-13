import 'dart:convert';
import 'dart:typed_data';

import 'package:vector_math/vector_math_64.dart';

enum ThreeViewerFormat { gltf, glb, obj, stl }

ThreeViewerFormat resolveFormat(String source, [ThreeViewerFormat? explicit]) {
  final match = RegExp(r'\.(gltf|glb|obj|stl)(?:\?|#|$)')
      .firstMatch(source.toLowerCase());
  return explicit ?? ThreeViewerFormat.values.byName(match?[1] ?? 'gltf');
}

typedef MeshFace = ({Vector3 a, Vector3 b, Vector3 c, List<double>? color});
typedef MeshLoader = Future<Uint8List> Function(Uri source);

class TriangleMesh {
  TriangleMesh(this.faces) {
    if (faces.isEmpty) throw const FormatException('No triangles');
    final low = faces.first.a.clone(), high = low.clone();
    for (final f in faces) {
      for (final p in [f.a, f.b, f.c]) {
        for (int i = 0; i < 3; i++) {
          if (!p[i].isFinite) throw const FormatException('Non-finite vertex');
          if (p[i] < low[i]) low[i] = p[i];
          if (p[i] > high[i]) high[i] = p[i];
        }
      }
    }
    center = (high + low) * .5;
    radius = (high - low).length * .5;
    if (radius == 0 || !radius.isFinite)
      throw const FormatException('Invalid mesh bounds');
  }
  final List<MeshFace> faces;
  late final Vector3 center;
  late final double radius;
  static Future<TriangleMesh> load(
    Uri source,
    MeshLoader read, {
    ThreeViewerFormat? format,
  }) async {
    final type = resolveFormat(source.toString(), format);
    final bytes = await read(source);
    final result = <MeshFace>[];
    void add(Vector3 a, Vector3 b, Vector3 c, [List<double>? color]) =>
        result.add((a: a, b: b, c: c, color: color));
    Vector3 point(List<String> fields) => Vector3(
      double.parse(fields[1]),
      double.parse(fields[2]),
      double.parse(fields[3]),
    );
    final data = ByteData.sublistView(bytes);
    int u32(int offset) => data.getUint32(offset, Endian.little);
    Vector3 vertex(ByteData b, int i) => Vector3(
      b.getFloat32(i, Endian.little),
      b.getFloat32(i + 4, Endian.little),
      b.getFloat32(i + 8, Endian.little),
    );
    if (type == ThreeViewerFormat.obj) {
      final vertices = <Vector3>[];
      for (final line in const LineSplitter().convert(utf8.decode(bytes))) {
        final fields = line.split('#').first.trim().split(RegExp(r'\s+'));
        if (fields.first == 'v') vertices.add(point(fields));
        if (fields.first != 'f') continue;
        final indices = fields.skip(1).map((token) {
          final i = int.parse(token.split('/').first);
          return vertices[i < 0 ? vertices.length + i : i - 1];
        }).toList();
        for (int i = 2; i < indices.length; i++)
          add(indices.first, indices[i - 1], indices[i]);
      }
    } else if (type == ThreeViewerFormat.stl) {
      if (bytes.length >= 84 && 84 + 50 * u32(80) == bytes.length) {
        for (int i = 96; i < bytes.length; i += 50)
          add(vertex(data, i), vertex(data, i + 12), vertex(data, i + 24));
      } else {
        final vertices = <Vector3>[];
        for (final line in const LineSplitter().convert(utf8.decode(bytes))) {
          final fields = line.trim().split(RegExp(r'\s+'));
          if (fields.first == 'vertex') vertices.add(point(fields));
          if (vertices.length == 3) {
            add(vertices[0], vertices[1], vertices[2]);
            vertices.clear();
          }
        }
      }
    } else {
      Uint8List? binary;
      Uint8List json = bytes;
      if (type == ThreeViewerFormat.glb) {
        if (u32(0) != 0x46546c67 ||
            u32(4) != 2 ||
            u32(8) != bytes.length ||
            u32(16) != 0x4e4f534a)
          throw const FormatException('Invalid GLB');
        final end = 20 + u32(12);
        json = Uint8List.sublistView(bytes, 20, end);
        if (end < bytes.length && u32(end + 4) == 0x004e4942)
          binary = Uint8List.sublistView(bytes, end + 8, end + 8 + u32(end));
      }
      final doc = jsonDecode(utf8.decode(json)) as Map;
      final buffers = <Uint8List>[];
      for (final raw in doc['buffers'] as List) {
        final path = raw['uri'] as String?;
        if (path == null) {
          if (binary == null) throw const FormatException('Missing BIN chunk');
          buffers.add(binary);
        } else if (path.startsWith('data:')) {
          buffers.add(UriData.parse(path).contentAsBytes());
        } else {
          final uri = source.resolve(path);
          if (!['http', 'https'].contains(uri.scheme) ||
              uri.origin != source.origin ||
              uri.userInfo.isNotEmpty)
            throw const FormatException(
              'External model buffer must share the source origin',
            );
          buffers.add(await read(uri));
        }
      }
      (ByteData, int, int, int) accessor(int i, bool positions) {
        final a = doc['accessors'][i];
        final view = doc['bufferViews'][a['bufferView']];
        final offset = view['byteOffset'] as int? ?? 0;
        final raw = ByteData.sublistView(
          buffers[view['buffer']],
          offset,
          offset + (view['byteLength'] as int),
        );
        final kind = a['componentType'] as int;
        if (a['type'] != (positions ? 'VEC3' : 'SCALAR') ||
            (positions ? kind != 5126 : ![5121, 5123, 5125].contains(kind)))
          throw const FormatException('Unsupported accessor');
        final width = positions
            ? 12
            : kind == 5121
            ? 1
            : kind == 5123
            ? 2
            : 4;
        final stride = view['byteStride'] as int? ?? width;
        final start = a['byteOffset'] as int? ?? 0;
        final count = a['count'] as int;
        if (count < 0 ||
            start < 0 ||
            stride < width ||
            start + (count - 1) * stride + width > raw.lengthInBytes)
          throw const FormatException('Accessor exceeds buffer');
        return (ByteData.sublistView(raw, start), count, stride, kind);
      }

      void mesh(int index, Matrix4 matrix) {
        for (final primitive in doc['meshes'][index]['primitives'] as List) {
          if ((primitive['mode'] ?? 4) != 4)
            throw const FormatException('Expected triangles');
          final (raw, count, stride, _) = accessor(
            primitive['attributes']['POSITION'],
            true,
          );
          final points = List.generate(
            count,
            (j) => matrix.transform3(vertex(raw, j * stride)),
          );
          final indices = primitive['indices'] == null
              ? null
              : accessor(primitive['indices'], false);
          Vector3 at(int i) {
            if (indices == null) return points[i];
            final (values, _, step, kind) = indices;
            return points[switch (kind) {
              5121 => values.getUint8(i * step),
              5123 => values.getUint16(i * step, Endian.little),
              _ => values.getUint32(i * step, Endian.little),
            }];
          }

          final material = primitive['material'];
          final rgba = material == null
              ? null
              : doc['materials'][material]['pbrMetallicRoughness']?['baseColorFactor']
                    as List?;
          final color = rgba?.map((e) => (e as num).toDouble()).toList();
          final length = indices?.$2 ?? count;
          for (int i = 0; i < length; i += 3)
            add(at(i), at(i + 1), at(i + 2), color);
        }
      }

      final active = <int>{};
      List<double> numbers(dynamic value) => [
        for (final n in value as List) (n as num).toDouble(),
      ];
      void visit(int i, Matrix4 parent) {
        if (!active.add(i)) throw const FormatException('Cyclic model');
        final node = doc['nodes'][i];
        final q = numbers(node['rotation'] ?? [0, 0, 0, 1]);
        final local = node['matrix'] != null
            ? Matrix4.fromList(numbers(node['matrix']))
            : Matrix4.compose(
                Vector3.array(numbers(node['translation'] ?? [0, 0, 0])),
                Quaternion(q[0], q[1], q[2], q[3]),
                Vector3.array(numbers(node['scale'] ?? [1, 1, 1])),
              );
        final world = parent * local;
        if (node['mesh'] != null) mesh(node['mesh'], world);
        for (final child in node['children'] ?? []) visit(child, world);
        active.remove(i);
      }

      if (doc['scenes'] != null) {
        for (final index in doc['scenes'][doc['scene'] ?? 0]['nodes'] ?? [])
          visit(index, Matrix4.identity());
      } else {
        for (int i = 0; i < (doc['meshes'] as List).length; i++)
          mesh(i, Matrix4.identity());
      }
    }
    return TriangleMesh(result);
  }
}
