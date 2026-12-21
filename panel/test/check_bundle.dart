// Headless check for a staged or installed .app. No window, pairing or model calls.
// dart panel/test/check_bundle.dart "/Applications/Agent Bridge.app"
import 'dart:convert';
import 'dart:io';
import 'package:bridge_panel/bridge_client.dart';

Future<void> main(List<String> args) async {
  if (args.length != 1 || !args.single.startsWith('/')) {
    throw ArgumentError('Expected an absolute Agent Bridge.app or executable path');
  }
  final path = args.single.endsWith('.app') ? '${args.single}/Contents/MacOS/Agent Bridge' : args.single;
  final executable = File(path).resolveSymbolicLinksSync();
  resolveRuntime(const {}, executable: executable);
  final contents = File(executable).parent.parent.path;
  for (final asset in ['index.html', 'main.dart.js']) {
    if (!File('$contents/Resources/bridge/panel/build/web/$asset').existsSync()) {
      throw StateError('Missing local mobile client asset: $asset');
    }
  }

  final temp = Directory.systemTemp.createTempSync('bridge-bundle-test-');
  try {
    final home = temp.resolveSymbolicLinksSync();
    final project = Directory('$home/示例 项目')..createSync();
    final bots = File('$home/bots.json')
      ..writeAsStringSync(
        jsonEncode([
          {'id': 'test', 'name': '本机样例', 'model': 'offline', 'endpoint': 'http://127.0.0.1:1/v1/chat/completions'},
        ]),
      );
    if ((await Process.run('/bin/chmod', ['600', bots.path])).exitCode != 0) {
      throw StateError('Cannot set fixture permissions');
    }
    for (final demo in [false, true]) {
      final client = BridgeClient(
        demo ? ['--demo'] : [],
        executable: executable,
        environment: {'HOME': home, 'BRIDGE_PANEL_PROJECT': project.path, 'AGENT_BRIDGE_CHAT_BOTS': bots.path},
      );
      try {
        final hub = await client.call('hubStatus');
        if (hub['running'] != false || hub['code'] != null || (hub['devices'] as List).isNotEmpty) {
          throw StateError('Unexpected pairing state on startup');
        }
        final inbox = await client.call('inbox');
        if (inbox['demo'] != demo ||
            (inbox['conversations'] as List).isNotEmpty != demo ||
            (!demo && (inbox['bots'] as List).single['name'] != '本机样例')) {
          throw StateError('Unexpected initial chat data');
        }
      } finally {
        client.dispose();
      }
    }
    stdout.writeln('Bundled stdio service, desktop Bot config, demo, pairing defaults and Web entry files OK');
  } finally {
    temp.deleteSync(recursive: true);
  }
}
