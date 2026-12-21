import 'dart:io';
import 'package:bridge_panel/bridge_client.dart';
import 'package:bridge_panel/dashboard.dart';
import 'package:bridge_panel/project_launcher.dart';
import 'package:bridge_panel/task.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

String temporaryHome() {
  final home = Directory.systemTemp.createTempSync('bridge-launch-test-');
  addTearDown(() => home.deleteSync(recursive: true));
  return home.resolveSymbolicLinksSync();
}

void main() {
  test('a packaged app resolves only its own absolute executables and rejects missing files or links', () {
    final home = temporaryHome();
    final contents = '$home/Agent Bridge.app/Contents';
    final executable = '$contents/MacOS/Agent Bridge';
    final resources = '$contents/Resources/bridge';
    final node = File('$resources/node/bin/node')..createSync(recursive: true);
    final script = File('$resources/plugins/agent-bridge/scripts/panel-server.mjs')..createSync(recursive: true);
    final env = {'BRIDGE_PANEL_NODE': '/bin/sh', 'BRIDGE_PANEL_SERVER': '/bin/sh'};
    expect(() => resolveRuntime(env, executable: executable), throwsA(isA<LaunchFailure>()));
    expect(Process.runSync('/bin/chmod', ['700', node.path]).exitCode, 0);
    expect(resolveRuntime(env, executable: executable), (node: node.path, script: script.path));
    script.deleteSync();
    expect(() => resolveRuntime(env, executable: executable), throwsA(isA<LaunchFailure>()));
    Link(script.path).createSync('/bin/sh');
    expect(() => resolveRuntime(env, executable: executable), throwsA(isA<LaunchFailure>()));
  });

  test('source startup requires absolute paths, including dependencies and bot configuration', () async {
    final home = temporaryHome();
    final source = {'BRIDGE_PANEL_SERVER': '/bin/sh', 'BRIDGE_PANEL_NODE': '/bin/sh', 'HOME': home};
    final executable = '$home/unbundled';
    expect(resolveRuntime(source, executable: executable).node, File('/bin/sh').resolveSymbolicLinksSync());
    for (final key in ['BRIDGE_PANEL_NODE', 'BRIDGE_PANEL_SERVER']) {
      expect(
        () => resolveRuntime({...source, key: 'relative'}, executable: executable),
        throwsA(isA<LaunchFailure>()),
      );
    }
    expect(() => canonicalProject('.'), throwsA(isA<LaunchFailure>()));
    expect(() => canonicalProject('/bin/sh'), throwsA(isA<LaunchFailure>()));
    final client = BridgeClient(
      [],
      executable: executable,
      environment: {...source, 'BRIDGE_PANEL_PROJECT': home, 'AGENT_BRIDGE_CHAT_BOTS': 'relative.json'},
    );
    addTearDown(client.dispose);
    await expectLater(client.call('hubStatus'), throwsA(isA<LaunchFailure>()));
  });

  test('a packaged process starts over stdio with its own cwd and a minimal environment', () async {
    final home = temporaryHome();
    final project = Directory('$home/本地 项目')..createSync();
    final alias = Link('$home/alias')..createSync(project.path);
    final contents = '$home/Agent Bridge.app/Contents';
    final root = '$contents/Resources/bridge';
    final node = File('$root/node/bin/node');
    node.parent.createSync(recursive: true);
    // A local stand-in for node validates exactly what crosses the process boundary.
    node.writeAsStringSync(r'''#!/bin/sh
exec /bin/sh "$@"
''');
    expect(Process.runSync('/bin/chmod', ['700', node.path]).exitCode, 0);
    final script = File('$root/plugins/agent-bridge/scripts/panel-server.mjs')..createSync(recursive: true);
    script.writeAsStringSync(r'''
set -eu
test "$1" = "$HOME/本地 项目"
test "$PWD" = "$HOME/Agent Bridge.app/Contents/Resources/bridge/plugins/agent-bridge/scripts"
test "$BRIDGE_PANEL_DEMO" = 1
test "$AGENT_BRIDGE_CHAT_BOTS" = "$HOME/bots.json"
test "$AGENT_BRIDGE_MOBILE_HOST" = 127.0.0.1
test -z "${NODE_OPTIONS-}${UNRELATED_KEY-}"
IFS= read -r line
printf '%s\n' '{"seq":1,"result":{"running":false}}'
''');
    final client = BridgeClient(
      ['--demo'],
      executable: '$contents/MacOS/Agent Bridge',
      environment: {
        'HOME': home,
        'BRIDGE_PANEL_PROJECT': alias.path,
        'AGENT_BRIDGE_CHAT_BOTS': '$home/bots.json',
        'AGENT_BRIDGE_MOBILE_HOST': '127.0.0.1',
        'UNRELATED_KEY': 'private',
        'NODE_OPTIONS': 'private',
        'BRIDGE_PANEL_NODE': '/bin/false',
      },
    );
    addTearDown(client.dispose);
    expect(await client.call('hubStatus'), {'running': false});
  });

  testWidgets('no-argument startup waits for an explicit directory and switching disposes only on confirmation', (
    tester,
  ) async {
    final home = temporaryHome();
    final project = Directory('$home/本地目录')..createSync();
    final alias = Link('$home/project')..createSync(project.path);
    final other = Directory('$home/第二个目录')..createSync();
    final projects = <String>[];
    var closed = 0;
    String? choice;
    var confirm = false;
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(projectChannel, (call) async {
      if (call.method == 'chooseDirectory') return choice;
      expect(call.method, 'confirmChange');
      return confirm;
    });
    addTearDown(() => messenger.setMockMethodCallHandler(projectChannel, null));
    await tester.pumpWidget(
      ProjectLauncher(
        environment: {'HOME': home},
        connect: (env) async {
          projects.add(env['BRIDGE_PANEL_PROJECT']!);
          expect(env['BRIDGE_PANEL_DEMO'], '0');
          return (
            call: (String op, [Json p = const {}]) async => {'conversations': [], 'bots': []},
            dispose: () {
              closed++;
            },
          );
        },
      ),
    );
    Future<void> choose() async {
      await tester.tap(find.text('选择项目文件夹'));
      await tester.pumpAndSettle();
    }

    expect(find.text('打开本地项目'), findsOneWidget);
    expect(projects, isEmpty);
    await choose(); // native cancellation
    expect(projects, isEmpty);
    choice = '$home/missing';
    await choose();
    expect(find.textContaining('无法访问项目文件夹'), findsOneWidget);
    expect(projects, isEmpty);
    choice = alias.path;
    await choose();
    expect(projects, [project.path]);
    expect(tester.widget<BridgePanel>(find.byType(BridgePanel)).projectName, '本地目录');
    await tester.tap(find.byTooltip('切换项目'));
    await tester.pumpAndSettle();
    expect(closed, 0);
    confirm = true;
    await tester.tap(find.byTooltip('切换项目'));
    await tester.pumpAndSettle();
    expect(closed, 1);
    choice = other.path;
    await choose();
    expect(projects, [project.path, other.path]);
    await tester.pumpWidget(const SizedBox());
    expect(closed, 2);
  });

  testWidgets('explicit demo bootstrap keeps its authorized project and reports startup failures safely', (
    tester,
  ) async {
    final home = temporaryHome();
    final started = <Map<String, String>>[];
    await tester.pumpWidget(
      ProjectLauncher(
        environment: {'HOME': home, 'BRIDGE_PANEL_PROJECT': home, 'BRIDGE_PANEL_DEMO': '1'},
        connect: (environment) async {
          started.add(environment);
          throw Exception('PRIVATE server diagnostics');
        },
      ),
    );
    await tester.pumpAndSettle();
    expect(started.single['BRIDGE_PANEL_PROJECT'], home);
    expect(started.single['BRIDGE_PANEL_DEMO'], '1');
    expect(find.textContaining('无法启动本机服务'), findsOneWidget);
    expect(find.textContaining('PRIVATE'), findsNothing);
    expect(find.text('选择项目文件夹'), findsOneWidget);
  });
}
