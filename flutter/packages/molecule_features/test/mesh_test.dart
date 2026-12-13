import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

final obj = utf8.encode(
  'v -1 -1 0\nv 1 -1 0\nv 1 1 0\nv -1 1 0\nf -4/1 -3/2 -2/3 -1/4',
);
Future<f.TriangleMesh> load(String extension, Uint8List bytes) =>
    f.TriangleMesh.load(
      Uri.parse('https://example.org/file.$extension?q=1'),
      (_) async => bytes,
    );

void main() {
  test('mesh loads OBJ polygon negative indices and ASCII and binary STL triangles', () async {
    expect(f.resolveFormat('file.OBJ#model'), f.ThreeViewerFormat.obj);
    expect(f.resolveFormat('blob:ref'), f.ThreeViewerFormat.gltf);
    final model = await load('obj', obj);
    expect(model.faces.length, 2);
    expect(model.faces.last.c.y, 1);
    expect(model.center.length, 0);
    final stl = await load(
      'stl',
      utf8.encode(
        'solid\n vertex 0 0 0\n vertex 2 0 0\n vertex 0 2 0\nendsolid',
      ),
    );
    expect(stl.center.x, 1);
    final bytes = ByteData(134)
      ..setUint32(80, 1, Endian.little)
      ..setFloat32(108, 2, Endian.little)
      ..setFloat32(124, 2, Endian.little);
    expect((await load('stl', bytes.buffer.asUint8List())).center, stl.center);
    await expectLater(load('obj', Uint8List(0)), throwsFormatException);
  });
  test('mesh resolves glTF and GLB indices, scene transforms, colors and bounds on buffer reads', () async {
    final bin = ByteData(40)
      ..setFloat32(12, 2, Endian.little)
      ..setFloat32(28, 2, Endian.little)
      ..setUint8(36, 2)
      ..setUint8(37, 1);
    final bytes = bin.buffer.asUint8List();
    final buffer = <String, Object>{
      'byteLength': 40,
      'uri': 'data:application/octet-stream;base64,${base64Encode(bytes)}',
    };
    final doc = {
      'asset': {'version': '2.0'},
      'buffers': [buffer],
      'bufferViews': [
        {'buffer': 0, 'byteLength': 36},
        {'buffer': 0, 'byteOffset': 36, 'byteLength': 3},
      ],
      'accessors': [
        {'bufferView': 0, 'type': 'VEC3', 'count': 3, 'componentType': 5126},
        {'bufferView': 1, 'type': 'SCALAR', 'count': 3, 'componentType': 5121},
      ],
      'materials': [
        {
          'pbrMetallicRoughness': {
            'baseColorFactor': [1, 0, 0, 1],
          },
        },
      ],
      'meshes': [
        {
          'primitives': [
            {
              'attributes': {'POSITION': 0},
              'indices': 1,
              'material': 0,
            },
          ],
        },
      ],
      'nodes': [
        {
          'translation': [4, 0, 0],
          'children': [1],
        },
        {
          'mesh': 0,
          'scale': [2, 2, 2],
        },
      ],
      'scenes': [
        {
          'nodes': [0],
        },
      ],
    };
    final m = await load('gltf', utf8.encode(jsonEncode(doc)));
    expect(m.center.x, 6);
    expect(m.faces.single.a.y, 4);
    expect(m.faces.single.color, [1, 0, 0, 1]);
    buffer.remove('uri');
    final raw = jsonEncode(doc),
        json = utf8.encode(raw.padRight((raw.length + 3) ~/ 4 * 4));
    final end = 20 + json.length;
    final glb = ByteData(end + 48)
      ..setUint32(0, 0x46546c67, Endian.little)
      ..setUint32(4, 2, Endian.little)
      ..setUint32(8, end + 48, Endian.little)
      ..setUint32(12, json.length, Endian.little)
      ..setUint32(16, 0x4e4f534a, Endian.little)
      ..setUint32(end, 40, Endian.little)
      ..setUint32(end + 4, 0x004e4942, Endian.little);
    final packed = glb.buffer.asUint8List()
      ..setAll(20, json)
      ..setAll(end + 8, bytes);
    expect((await load('glb', packed)).center, m.center);
    buffer['uri'] = 'https://other.example/mesh.bin';
    await expectLater(
      load('gltf', utf8.encode(jsonEncode(doc))),
      throwsFormatException,
    );
  });
  testWidgets(
    'mesh renders a lit surface, rotates on drag and reports load errors',
    (tester) async {
      int loads = 0, errors = 0;
      Widget viewer(Uint8List bytes) => MaterialApp(
        home: Scaffold(
          body: f.ThreeViewer(
            src: Uri.parse('scene.obj'),
            read: (_) async => bytes,
            onLoad: () => loads++,
            onError: (_) => errors++,
          ),
        ),
      );
      await tester.pumpWidget(viewer(obj));
      await tester.pumpAndSettle();
      expect(loads, 1);
      f.MeshPainter painter() => tester
          .widgetList<CustomPaint>(find.byType(CustomPaint))
          .map((w) => w.painter)
          .whereType<f.MeshPainter>()
          .single;
      final recorder = ui.PictureRecorder();
      painter().paint(Canvas(recorder), const Size.square(100));
      final picture = recorder.endRecording();
      final image = picture.toImageSync(100, 100);
      final rgba = await tester.runAsync(
        () => image.toByteData(format: ui.ImageByteFormat.rawRgba),
      );
      expect(rgba!.getUint8(4 * 5030 + 3), 255);
      expect(rgba.getUint8(3), 0);
      image.dispose();
      picture.dispose();
      await tester.drag(find.byType(f.ThreeViewer), const Offset(100, 0));
      await tester.pumpAndSettle();
      expect(painter().yaw, greaterThan(0));
      await tester.pumpWidget(viewer(Uint8List(0)));
      await tester.pumpAndSettle();
      expect(errors, 1);
      expect(find.text('Failed to load 3D model.'), findsOneWidget);
    },
  );

  testWidgets(
    'ThreeViewer enforces minHeight, preserves background during load/error, fences stale loads and avoids reloads on presentation prop changes',
    (tester) async {
      expect(f.resolveFormat('model.gltf'), f.ThreeViewerFormat.gltf);
      expect(f.resolveFormat('model.glb?v=1'), f.ThreeViewerFormat.glb);
      expect(f.resolveFormat('model.STL#top'), f.ThreeViewerFormat.stl);
      expect(
        f.resolveFormat('unknown', f.ThreeViewerFormat.obj),
        f.ThreeViewerFormat.obj,
      );

      var readCalls = 0;
      var loadCalls = 0;
      final first = Completer<Uint8List>();
      final second = Completer<Uint8List>();
      Future<Uint8List> reader(Uri uri) {
        readCalls++;
        return uri.path.endsWith('first.obj') ? first.future : second.future;
      }

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: f.ThreeViewer(
                src: Uri.parse('https://example.org/first.obj'),
                read: reader,
                background: Colors.indigo,
                onLoad: () => loadCalls++,
              ),
            ),
          ),
        ),
      );
      expect(
        tester.getSize(find.byType(f.ThreeViewer)).height,
        greaterThanOrEqualTo(240),
      );
      expect(find.byType(CircularProgressIndicator), findsOneWidget);

      // Supersede first load before it resolves.
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: f.ThreeViewer(
                src: Uri.parse('https://example.org/second.obj'),
                read: reader,
                background: Colors.indigo,
                onLoad: () => loadCalls++,
              ),
            ),
          ),
        ),
      );
      second.complete(obj);
      await tester.pumpAndSettle();
      expect(loadCalls, 1);
      first.complete(Uint8List(0));
      await tester.pump();
      expect(find.text('Failed to load 3D model.'), findsNothing);

      // Changing lighting/background/autoRotate/onLoad must NOT reload the mesh.
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: f.ThreeViewer(
                src: Uri.parse('https://example.org/second.obj'),
                read: reader,
                lighting: f.ThreeViewerLighting.sunset,
                background: Colors.teal,
                autoRotate: true,
                onLoad: () => loadCalls++,
              ),
            ),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 50));
      expect(readCalls, 2);
      expect(loadCalls, 1);
    },
  );
}
