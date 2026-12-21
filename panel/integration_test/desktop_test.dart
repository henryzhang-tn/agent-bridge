import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/rendering.dart';
import 'package:bridge_panel/bridge_client.dart';
import 'package:bridge_panel/dashboard.dart';
import 'package:bridge_panel/usage_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:xterm/xterm.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('macOS desktop to stdio to a real private PTY', (tester) async {
    final root = Directory.systemTemp.createTempSync('panel-native-');
    final project = root.resolveSymbolicLinksSync();
    final job = Directory('$project/.agent-bridge/tasks/desktop-check')
      ..createSync(recursive: true);
    final client = BridgeClient(
      [],
      environment: {
        'BRIDGE_PANEL_PROJECT': project,
        'BRIDGE_PANEL_NODE': const String.fromEnvironment('PANEL_NODE'),
        'BRIDGE_PANEL_SERVER': const String.fromEnvironment('PANEL_SERVER'),
        'HOME': project,
      },
    );
    addTearDown(() {
      client.dispose();
      root.deleteSync(recursive: true);
    });
    File('${job.path}/state.json').writeAsStringSync(
      jsonEncode({
        'schema': 1,
        'id': 'desktop-check',
        'project': project,
        'job': job.path,
        'worker': 'codex',
        'model': 'local',
        'status': 'ready_for_review',
        'usage': {'inputTokens': 100, 'outputTokens': 23},
      }),
    );
    void log(String phase) {
      File('${job.path}/progress.json').writeAsStringSync(
        jsonEncode({
          'jobId': 'desktop-check',
          'phase': phase,
          'lastActivityAt': DateTime.now().toUtc().toIso8601String(),
        }),
      );
    }

    log('reasoning');
    await tester.pumpWidget(
      BridgePanel(
        initialInbox: false,
        call: client.call,
        disposeClient: client.dispose,
        usage: (data) => UsageView(data: data),
      ),
    );
    Future<void> waitFor(bool Function() check, String name) async {
      for (var i = 0; i < 80; i++) {
        if (check()) return;
        await tester.pump(const Duration(milliseconds: 100));
      }
      fail('Timed out waiting for $name');
    }

    Future<void> click(Finder f) async {
      await tester.tap(f);
      await tester.pumpAndSettle(
        const Duration(milliseconds: 100),
        EnginePhase.sendSemanticsUpdate,
        const Duration(seconds: 5),
      );
    }

    await waitFor(() => find.text('模型推理').evaluate().isNotEmpty, 'log');
    log('tools');
    await waitFor(() => find.text('执行工具').evaluate().isNotEmpty, 'refresh');
    await click(find.text('打开独立终端'));
    final terminal = find.byType(TerminalView);
    await waitFor(() => terminal.evaluate().isNotEmpty, 'terminal');
    final tty = tester.widget<TerminalView>(terminal).terminal;
    tty.textInput("printf 'mac%s\\n' OS_OK > proof; cat proof\r");
    await waitFor(
      () => tty.buffer.getText().contains('macOS_OK'),
      'shell output',
    );
    expect(File('$project/proof').readAsStringSync(), 'macOS_OK\n');
    tty.textInput('sleep 1; echo kept > background\r');
    await click(find.byTooltip('收起终端'));
    await waitFor(
      () => File('$project/background').existsSync(),
      'background shell',
    );
    await click(find.text('用量与效率'));
    expect(find.text('统计口径'), findsOneWidget);
    expect(find.textContaining('123'), findsWidgets);
    await click(find.text('任务与终端'));
    await click(find.byTooltip('展开终端'));
    expect(tester.widget<TerminalView>(terminal).terminal, same(tty));
    await click(find.byTooltip('关闭终端'));
    await click(find.text('确认关闭'));
    await waitFor(() => terminal.evaluate().isEmpty, 'close');
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('sample comparison and separate workspace terminals', (
    tester,
  ) async {
    const node = String.fromEnvironment('PANEL_NODE');
    const server = String.fromEnvironment('PANEL_SERVER');
    final example = File(server).parent.parent.parent.parent.uri
        .resolve('tests/fixtures/panel-example.mjs')
        .toFilePath();
    final result = await Process.run(node, [example]);
    expect(result.exitCode, 0);
    final project = (result.stdout as String).trim();
    expect(
      Directory(project).uri.pathSegments,
      contains(startsWith('bridge-usage-panel-')),
    );
    final client = BridgeClient(
      [],
      environment: {
        'BRIDGE_PANEL_PROJECT': project,
        'BRIDGE_PANEL_NODE': node,
        'BRIDGE_PANEL_SERVER': server,
        'HOME': project,
      },
    );
    addTearDown(() {
      client.dispose();
      Directory(project).deleteSync(recursive: true);
    });
    final boundary = GlobalKey();
    await tester.pumpWidget(
      RepaintBoundary(
        key: boundary,
        child: BridgePanel(
          initialInbox: false,
          call: client.call,
          disposeClient: client.dispose,
          usage: (data) => UsageView(data: data),
        ),
      ),
    );
    Future<void> until(bool Function() check) async {
      for (var i = 0; i < 100; i++) {
        if (check()) return;
        await tester.pump(const Duration(milliseconds: 100));
      }
      fail('Desktop view did not update');
    }

    Future<void> click(Finder f) async {
      await tester.tap(f);
      await tester.pump(const Duration(milliseconds: 350));
      await tester.pump();
    }

    Future<void> capture(String name) async {
      const dir = String.fromEnvironment('PANEL_SCREENSHOTS');
      if (dir.isEmpty) return;
      final view =
          boundary.currentContext!.findRenderObject() as RenderRepaintBoundary;
      final image = await view.toImage(pixelRatio: 1.0);
      final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
      File('$dir/$name.png').writeAsBytesSync(bytes!.buffer.asUint8List());
      image.dispose();
    }

    final terminal = find.byType(TerminalView);
    await until(() => find.text('打开独立终端').evaluate().isNotEmpty);
    await click(find.text('打开独立终端'));
    await until(() => terminal.evaluate().isNotEmpty);
    final one = tester.widget<TerminalView>(terminal).terminal;
    one.textInput('cat README.txt\r');
    await until(
      () => one.buffer.getText().contains('Synthetic Agent Bridge sample.'),
    );
    await capture('terminal');
    await click(find.text('task-1').first);
    await click(find.text('打开独立终端'));
    await until(() => terminal.evaluate().isNotEmpty);
    final two = tester.widget<TerminalView>(terminal).terminal;
    expect(two, isNot(same(one)));
    two.textInput('echo second-workspace > proof; cat proof\r');
    await until(() => two.buffer.getText().contains('second-workspace'));
    await until(
      () =>
          Directory(project)
              .listSync(recursive: true)
              .where((f) => f.path.endsWith('/proof'))
              .length ==
          1,
    );
    await click(find.text('用量与效率'));
    await until(() => find.textContaining('多用 400').evaluate().isNotEmpty);
    expect(find.textContaining('快 1 分 20 秒'), findsOneWidget);
    await capture('usage');
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('desktop inbox, collaboration details and explicit send', (
    tester,
  ) async {
    const node = String.fromEnvironment('PANEL_NODE');
    const server = String.fromEnvironment('PANEL_SERVER');
    final example = File(server).parent.parent.parent.parent.uri
        .resolve('tests/fixtures/panel-example.mjs')
        .toFilePath();
    final result = await Process.run(node, [example]);
    expect(result.exitCode, 0);
    final project = (result.stdout as String).trim();
    expect(
      Directory(project).uri.pathSegments,
      contains(startsWith('bridge-usage-panel-')),
    );
    final client = BridgeClient(
      [],
      environment: {
        'BRIDGE_PANEL_PROJECT': project,
        'BRIDGE_PANEL_DEMO': '1',
        'BRIDGE_PANEL_NODE': node,
        'BRIDGE_PANEL_SERVER': server,
        'HOME': project,
      },
    );
    addTearDown(() {
      client.dispose();
      Directory(project).deleteSync(recursive: true);
    });
    final boundary = GlobalKey();
    await tester.pumpWidget(
      RepaintBoundary(
        key: boundary,
        child: BridgePanel(
          call: client.call,
          disposeClient: client.dispose,
          usage: (data) => UsageView(data: data),
        ),
      ),
    );
    Future<void> wait(Finder finder) async {
      for (var i = 0; i < 80; i++) {
        if (finder.evaluate().isNotEmpty) return;
        await tester.pump(const Duration(milliseconds: 100));
      }
      fail('Missing $finder');
    }

    Future<void> tap(Finder finder) async {
      await wait(finder);
      await tester.tap(finder.first);
      await tester.pump(const Duration(milliseconds: 450));
      await tester.pump();
    }

    Future<void> capture(String name) async {
      const dir = String.fromEnvironment('PANEL_SCREENSHOTS');
      if (dir.isEmpty) return;
      final view =
          boundary.currentContext!.findRenderObject() as RenderRepaintBoundary;
      final image = await view.toImage(pixelRatio: 1.0);
      final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
      File('$dir/$name.png').writeAsBytesSync(bytes!.buffer.asUint8List());
      image.dispose();
    }

    await wait(find.text('移动端会话同步'));
    await tap(find.byTooltip('会话详情'));
    await wait(find.text('任务与用量'));
    await tester.pump(const Duration(seconds: 1));
    await tap(find.textContaining('Codex → Z Code'));
    await tap(find.text('断线恢复验证'));
    await capture('desktop-inbox');
    await tap(find.byTooltip('关闭详情'));
    await tap(find.text('接口字段核对'));
    await tester.enterText(find.byKey(const ValueKey('message-draft')), '验收测试');
    await tester.pump();
    await tap(find.byTooltip('发送消息'));
    await wait(find.text('确认发送'));
    final before = await client.call('inbox');
    expect(jsonEncode(before), isNot(contains('验收测试')));
    await tap(find.text('确认发送'));
    await wait(find.textContaining('已收到「验收测试」', findRichText: true));
    final after = await client.call('inbox');
    expect(jsonEncode(after), contains('已收到「验收测试」'));
    await tap(find.text('任务与终端'));
    await wait(find.text('打开独立终端'));
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
    'desktop saves, reopens, previews and deletes a local-only chat',
    (tester) async {
      final root = Directory.systemTemp.createTempSync('bridge-private-chat-');
      final home = root.resolveSymbolicLinksSync();
      final project = Directory('$home/workspace')..createSync();
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      var requests = 0;
      server.listen((request) async {
        requests++;
        await request.drain<void>();
        request.response.write(
          jsonEncode({
            'choices': [
              {
                'message': {
                  'role': 'assistant',
                  'content': '两端均已核对，任务记录可以在本机回看。',
                },
              },
            ],
            'usage': {'total_tokens': 87},
          }),
        );
        await request.response.close();
      });
      final bots = File('$home/bots.json')
        ..writeAsStringSync(
          jsonEncode([
            {
              'id': 'local',
              'name': '记录助手',
              'model': 'local-test',
              'endpoint': 'http://127.0.0.1:${server.port}/v1/chat/completions',
            },
          ]),
        );
      expect((await Process.run('/bin/chmod', ['600', bots.path])).exitCode, 0);
      BridgeClient start({bool configured = false}) => BridgeClient(
        [],
        environment: {
          'BRIDGE_PANEL_PROJECT': project.path,
          'BRIDGE_PANEL_NODE': const String.fromEnvironment('PANEL_NODE'),
          'BRIDGE_PANEL_SERVER': const String.fromEnvironment('PANEL_SERVER'),
          'HOME': home,
          if (configured) 'AGENT_BRIDGE_CHAT_BOTS': bots.path,
        },
      );
      var client = start(configured: true);
      addTearDown(() async {
        client.dispose();
        await server.close(force: true);
        root.deleteSync(recursive: true);
      });
      final boundary = GlobalKey();
      Future<void> boot() => tester.pumpWidget(
        RepaintBoundary(
          key: boundary,
          child: BridgePanel(
            call: client.call,
            disposeClient: client.dispose,
            usage: (data) => UsageView(data: data),
          ),
        ),
      );
      Future<void> wait(Finder target) async {
        for (var i = 0; i < 80; i++) {
          if (target.evaluate().isNotEmpty) return;
          await tester.pump(const Duration(milliseconds: 100));
        }
        fail('Missing $target');
      }

      Future<void> click(Finder target) async {
        await wait(target);
        await tester.tap(target.first);
        await tester.pump(const Duration(milliseconds: 450));
        await tester.pump();
      }

      const question = '断网后如何回看任务？';
      final answer = find.textContaining('两端均已核对', findRichText: true);
      await boot();
      await wait(find.text('暂无会话'));
      await click(find.byTooltip('新建对话'));
      await click(find.text('记录助手'));
      await click(find.text('创建单聊'));
      final field = find.byKey(const ValueKey('message-draft'));
      await wait(field);
      await tester.enterText(field, question);
      await tester.pump();
      await click(find.byTooltip('发送消息'));
      expect(requests, 0);
      await click(find.text('确认发送'));
      await wait(answer);
      await click(find.byTooltip('保存到本机'));
      expect(Directory('$home/.agent-bridge-chat-archive').existsSync(), false);
      await click(find.text('确认保存'));
      await wait(find.text('本机存档'));
      await tester.pumpWidget(const SizedBox());
      client = start();
      await boot();
      await wait(answer);
      expect(field, findsNothing);
      expect((await client.call('hubStatus'))['running'], false);
      await click(find.text('设备与授权'));
      await wait(find.text('本机预览'));
      await tester.pump(const Duration(milliseconds: 500));
      const dir = String.fromEnvironment('PANEL_SCREENSHOTS');
      if (dir.isNotEmpty) {
        final view =
            boundary.currentContext!.findRenderObject()
                as RenderRepaintBoundary;
        final image = await view.toImage(pixelRatio: 1.0);
        final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
        File(
          '$dir/desktop-access.png',
        ).writeAsBytesSync(bytes!.buffer.asUint8List());
        image.dispose();
      }
      await click(find.text('本机预览'));
      await wait(find.text(question));
      await click(find.text('关闭预览'));
      expect(find.text('已选 0'), findsOneWidget);
      await click(find.byTooltip('彻底删除本机存档'));
      await click(find.text('确认彻底删除'));
      await wait(find.text('已选 0'));
      expect((await client.call('inbox'))['conversations'], isEmpty);
      expect(requests, 1);
      await tester.pumpWidget(const SizedBox());
    },
  );
}
