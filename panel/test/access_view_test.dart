import 'package:bridge_panel/inbox_access.dart';
import 'package:bridge_panel/task.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _AccessFixture {
  final sources = <Json>[
    {
      'id': 'native',
      'title': '原生记录',
      'platform': 'Codex',
      'previewable': true,
      'enabled': false,
      'reason': '只读',
    },
    {'id': 'task', 'title': '终端测试', 'platform': 'Bridge', 'previewable': false, 'enabled': false},
    {
      'id': 'archive',
      'title': '本地快照',
      'platform': 'Codex',
      'previewable': true,
      'archived': true,
      'enabled': true,
    },
  ];
  final calls = <(String, Json)>[];
  bool previewFails = false;
  bool deletionFails = false;

  List<Json> sent(String op) => [
    for (final call in calls)
      if (call.$1 == op) call.$2,
  ];

  Future<dynamic> call(String op, [Json p = const {}]) async {
    calls.add((op, p));
    switch (op) {
      case 'sources':
        return {'sources': sources.map((item) => Json.of(item)).toList()};
      case 'hubStatus':
        return {'running': false};
      case 'previewSource':
        if (previewFails) throw StateError('private error');
        return {'title': '预览标题', 'platform': 'Codex', 'text': '已脱敏片段'};
      case 'authorize':
        sources.singleWhere((item) => item['id'] == p['id'])['enabled'] = p['enabled'];
        return {};
      case 'deleteArchive':
        if (deletionFails) throw StateError('private error');
        sources.removeWhere((item) => item['id'] == p['id']);
        return {};
      default:
        throw StateError('Unexpected operation');
    }
  }

  Future<void> open(WidgetTester tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(780, 540);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: AccessView(call: call)),
      ),
    );
    await tester.pumpAndSettle();
  }
}

Future<void> _tap(WidgetTester tester, Finder f) async {
  await tester.ensureVisible(f);
  await tester.tap(f);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('filtering never reads previews and only a checkbox changes authorization', (t) async {
    final host = _AccessFixture();
    await host.open(t);
    expect(find.byKey(const ValueKey('preview-task')), findsNothing);
    expect(find.byKey(const ValueKey('delete-native')), findsNothing);
    await _tap(t, find.text('全部来源'));
    await _tap(t, find.text('Codex').last);
    expect(find.text('终端测试'), findsNothing);
    await t.enterText(find.byType(TextField), '原生');
    await t.pump();
    expect(find.text('本地快照'), findsNothing);
    expect(host.sent('previewSource'), isEmpty);
    await _tap(t, find.byKey(const ValueKey('preview-native')));
    expect(host.sent('previewSource'), [
      {'id': 'native'},
    ]);
    expect(find.text('已脱敏片段'), findsOneWidget);
    await _tap(t, find.text('关闭预览'));
    expect(find.text('已脱敏片段'), findsNothing);
    expect(host.sent('authorize'), isEmpty);
    await _tap(t, find.byTooltip('清空搜索'));
    await _tap(t, find.text('原生记录'));
    expect(host.sent('authorize'), [
      {'id': 'native', 'enabled': true},
    ]);
    await _tap(t, find.text('已选'));
    expect(find.text('原生记录'), findsOneWidget);
    await _tap(t, find.text('原生记录'));
    expect(find.text('原生记录'), findsNothing);
    expect(host.sent('previewSource'), hasLength(1));
    await t.pumpWidget(const SizedBox());
  });

  testWidgets('archive deletion requires explicit confirmation and refreshes the list', (t) async {
    final host = _AccessFixture();
    await host.open(t);
    await _tap(t, find.text('本机存档'));
    expect(find.text('原生记录'), findsNothing);
    await _tap(t, find.byTooltip('彻底删除本机存档'));
    expect(find.textContaining('原聊天会保留'), findsOneWidget);
    await _tap(t, find.text('取消'));
    expect(host.sent('deleteArchive'), isEmpty);
    await _tap(t, find.byTooltip('彻底删除本机存档'));
    await _tap(t, find.text('确认彻底删除'));
    expect(host.sent('deleteArchive'), [
      {'id': 'archive', 'confirmed': true},
    ]);
    expect(host.sent('sources'), hasLength(2));
    expect(host.sent('authorize'), isEmpty);
    expect(find.text('本地快照'), findsNothing);
    expect(find.text('暂无匹配的会话'), findsOneWidget);
    await t.pumpWidget(const SizedBox());
  });

  testWidgets('failed preview or delete does not leak raw backend errors', (t) async {
    final host = _AccessFixture()
      ..previewFails = true
      ..deletionFails = true;
    await host.open(t);
    await _tap(t, find.byKey(const ValueKey('preview-native')));
    expect(find.textContaining('暂时无法预览'), findsOneWidget);
    expect(find.textContaining('private error'), findsNothing);
    await _tap(t, find.text('关闭预览'));
    await _tap(t, find.byKey(const ValueKey('delete-archive')));
    await _tap(t, find.text('确认彻底删除'));
    expect(find.textContaining('无法确认存档删除结果'), findsOneWidget);
    expect(find.text('本地快照'), findsOneWidget);
    expect(find.textContaining('private error'), findsNothing);
    expect(host.sent('authorize'), isEmpty);
    await t.pumpWidget(const SizedBox());
  });
}
