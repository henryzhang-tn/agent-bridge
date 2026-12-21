import 'package:bridge_panel/dashboard.dart';
import 'package:bridge_panel/task.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:xterm/xterm.dart';

Json task(String name, {String goal = 'sample', bool sendable = true}) => {
  'id': name,
  'taskId': name,
  'goalId': goal,
  'worker': 'codex',
  'participant': 'agent-$name',
  'model': 'local-fixture',
  'mode': 'hybrid',
  'status': 'running',
  'phase': 'tools',
  'workspace': '/tmp/$name',
  'sendable': sendable,
  'endpoint': 'https://$name.invalid',
  'events': [
    {
      'at': '2026-12-19T07:05:33.000Z',
      'phase': 'reasoning',
      'active': 0,
      'completed': 2,
      'failed': 0,
      'blocked': false,
    },
  ],
};

class Harness {
  final tasks = [
    task('alpha'),
    task('beta'),
    task('outside', goal: 'other'),
    task('disabled', sendable: false),
  ];
  final calls = <(String, Json)>[];
  bool disposed = false;
  bool readTimeout = false;

  List<Json> requests(String op) => [
    for (final call in calls)
      if (call.$1 == op) call.$2,
  ];

  Future<dynamic> call(String op, [Json data = const {}]) async {
    calls.add((op, data));
    switch (op) {
      case 'snapshot':
        return {'tasks': tasks, 'usage': <String, dynamic>{}};
      case 'open':
        return {'shell': 'pty-${data["id"]}'};
      case 'read':
        if (readTimeout) throw StateError('timeout');
        return {
          'output': data['offset'] == 0 ? 'target private' : '',
          'offset': 14,
          'truncated': false,
          'closed': false,
        };
      case 'share':
        return {'status': 'queued'};
      default:
        return {};
    }
  }

  Future<void> boot(WidgetTester tester) async {
    await tester.pumpWidget(
      BridgePanel(
        initialInbox: false,
        call: call,
        disposeClient: () => disposed = true,
        usage: (_) => const Text('Test analytics'),
      ),
    );
    await tester.pump();
  }
}

Future<void> click(WidgetTester tester, Finder finder) async {
  await tester.tap(finder);
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 350));
}

Future<void> open(WidgetTester tester) async {
  await click(tester, find.text('打开独立终端'));
  await tester.pump();
}

void main() {
  testWidgets('a failed read suspends input without discarding the shell', (
    tester,
  ) async {
    final service = Harness();
    await service.boot(tester);
    await open(tester);
    final view = find.byType(TerminalView);
    final tty = tester.widget<TerminalView>(view).terminal;
    service.readTimeout = true;
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump();
    expect(tester.widget<TerminalView>(view).readOnly, isTrue);
    tty.textInput('blocked');
    expect(service.requests('write'), isEmpty);
    service.readTimeout = false;
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();
    expect(tester.widget<TerminalView>(view).readOnly, isFalse);
    tty.textInput('ok');
    expect(service.requests('write'), [
      {'shell': 'pty-alpha', 'text': 'ok'},
    ]);
    expect(service.requests('open'), hasLength(1));
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
    'refreshes task logs and retains separate PTYs across folding and navigation',
    (tester) async {
      final service = Harness();
      await service.boot(tester);
      expect(find.text('模型推理'), findsOneWidget);
      service.tasks.first['events'][0]['phase'] = 'responding';
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
      expect(find.text('生成回复'), findsOneWidget);

      await open(tester);
      final alpha = tester
          .widget<TerminalView>(find.byType(TerminalView))
          .terminal;
      expect(alpha.buffer.getText(), contains('target private'));
      await tester.tap(find.byType(TerminalView));
      await tester.pump();
      tester.testTextInput.enterText('pwd');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      expect(service.requests('write'), [
        {'shell': 'pty-alpha', 'text': 'pwd'},
        {'shell': 'pty-alpha', 'text': '\r'},
      ]);
      expect(service.requests('resize'), isNotEmpty);
      await click(tester, find.byTooltip('收起终端'));
      expect(find.byType(TerminalView), findsNothing);
      expect(find.text('后台运行中'), findsOneWidget);
      await click(tester, find.text('beta'));
      await open(tester);
      final beta = tester
          .widget<TerminalView>(find.byType(TerminalView))
          .terminal;
      expect(beta, isNot(same(alpha)));
      await click(tester, find.text('用量与效率'));
      expect(find.text('Test analytics'), findsOneWidget);
      await click(tester, find.text('任务与终端'));
      await click(tester, find.text('alpha'));
      await click(tester, find.byTooltip('展开终端'));
      expect(
        tester.widget<TerminalView>(find.byType(TerminalView)).terminal,
        same(alpha),
      );
      expect(service.requests('open'), hasLength(2));
      expect(service.requests('close'), isEmpty);
      await click(tester, find.byTooltip('关闭终端'));
      await click(tester, find.text('取消'));
      expect(service.requests('close'), isEmpty);
      await click(tester, find.byTooltip('关闭终端'));
      await click(tester, find.text('确认关闭'));
      expect(service.requests('close'), [
        {'shell': 'pty-alpha'},
      ]);
      expect(service.requests('share'), isEmpty);
      await tester.pumpWidget(const SizedBox());
      expect(service.disposed, isTrue);
    },
  );

  testWidgets(
    'only explicitly confirmed terminal selection reaches an eligible recipient',
    (tester) async {
      final service = Harness();
      await service.boot(tester);
      await open(tester);
      expect(
        tester
            .widget<TextButton>(find.widgetWithText(TextButton, '发送选区'))
            .onPressed,
        isNull,
      );
      final render = tester
          .state<TerminalViewState>(find.byType(TerminalView))
          .renderTerminal;
      final origin = render.localToGlobal(render.getOffset(CellOffset(0, 0)));
      final end = render.localToGlobal(render.getOffset(CellOffset(5, 0)));
      await tester.dragFrom(
        origin + const Offset(1, 2),
        end - origin,
        kind: PointerDeviceKind.mouse,
      );
      await tester.pump();
      await click(tester, find.text('发送选区'));
      expect(find.text('target'), findsOneWidget);
      expect(find.text('target private'), findsNothing);
      expect(
        tester
            .widget<FilledButton>(find.widgetWithText(FilledButton, '确认发送'))
            .onPressed,
        isNull,
      );
      await click(tester, find.text('取消'));
      expect(service.requests('share'), isEmpty);
      await click(tester, find.text('发送选区'));
      await click(tester, find.byType(DropdownButtonFormField<Task>));
      await tester.pumpAndSettle();
      expect(find.textContaining(' ·  outside'), findsNothing);
      expect(find.textContaining(' ·  disabled'), findsNothing);
      await click(tester, find.textContaining(' ·  beta').last);
      await tester.pumpAndSettle();
      expect(find.textContaining('https://beta.invalid'), findsOneWidget);
      expect(service.requests('share'), isEmpty);
      await click(tester, find.text('确认发送'));
      await tester.pump();
      expect(service.requests('share'), [
        {
          'shell': 'pty-alpha',
          'source': 'alpha',
          'text': 'target',
          'id': 'beta',
        },
      ]);
      expect(find.textContaining('已排队'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    },
  );
}
