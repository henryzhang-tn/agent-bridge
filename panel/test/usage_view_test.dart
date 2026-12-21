import 'package:bridge_panel/task.dart';
import 'package:bridge_panel/usage_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Json metrics({
  String? goal,
  String mode = 'standard',
  int? tokens = 1200,
  String quality = 'accepted',
  String? source,
}) => {
  'goalId': goal,
  'mode': mode,
  'totalTokens': tokens,
  'inputTokens': 1000,
  'outputTokens': 200,
  'cacheReadTokens': 500,
  'cacheWriteTokens': null,
  'reasoningTokens': 20,
  'coverage': {
    'totalTokens': tokens == null ? 0 : 2,
    'inputTokens': 2,
    'outputTokens': 2,
    'cacheReadTokens': 1,
    'cacheWriteTokens': 0,
    'reasoningTokens': 1,
    'estimatedMessageTokens': 2,
  },
  'jobs': 2,
  'reported': tokens == null ? 0 : 2,
  'messages': 4,
  'characters': 21,
  'estimatedMessageTokens': 8,
  'quality': quality,
  'elapsedMs': quality != 'accepted'
      ? null
      : mode == 'standard'
      ? 100
      : 75,
  'retries': 1,
  'reworks': 0,
  'conditions': {'source': ?source},
};

Json sample(String status) {
  final base = metrics(goal: 'base', source: 'aaa');
  final hybrid = metrics(
    goal: 'peer',
    mode: 'hybrid',
    source: status == 'missing_baseline' ? 'bbb' : 'aaa',
    tokens: status == 'partial_usage' ? null : 1500,
    quality: status == 'unaccepted' ? 'failed' : 'accepted',
  );
  final pair = {
    'standard': status == 'missing_baseline' ? null : base,
    'hybrid': hybrid,
    'status': status,
    if (['paired', 'partial_usage'].contains(status)) ...{'elapsedMsDelta': -25, 'elapsedPct': -25},
    if (status == 'paired') ...{'workerTokensDelta': 300, 'workerTokensPct': 25},
  };
  return {
    'total': metrics(),
    'comparisons': [pair],
    'goals': [base, hybrid],
    'agents': [
      {...base, 'participantId': 'runner', 'worker': 'codex'},
    ],
    'workers': [
      {...base, 'worker': 'codex'},
    ],
    'tasks': [
      {...base, 'taskId': 'build'},
    ],
    'modes': [base, hybrid],
  };
}

Future<void> mount(WidgetTester tester, Json data, {double width = 980, double height = 890}) async {
  await tester.binding.setSurfaceSize(Size(width, height));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(body: UsageView(data: data)),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('separates worker usage, coverage, message estimates and end-to-end changes', (tester) async {
    await mount(tester, sample('paired'));
    expect(find.textContaining('主 Agent 用量不可见'), findsOneWidget);
    expect(find.text('1,200'), findsOneWidget);
    expect(find.text('覆盖 1/2 次'), findsWidgets);
    expect(find.text('未知'), findsOneWidget);
    expect(find.textContaining('正文估算  8 Token'), findsOneWidget);
    expect(find.textContaining('消息 4 条   ·   正文估算 8 Token'), findsNWidgets(2));
    expect(find.textContaining('快 25 毫秒（25%）'), findsOneWidget);
    expect(find.textContaining('多用 300 Token（25%）'), findsOneWidget);
    expect(find.textContaining('重试 1   ·   返工 0'), findsNWidgets(2));
    expect(find.text('通过验收'), findsNWidgets(2));
    await tester.tap(find.text('统计口径'));
    await tester.pumpAndSettle();
    expect(find.textContaining('无法给出固定误差范围'), findsOneWidget);
    await tester.tap(find.text('关闭'));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('switches all detail dimensions and exposes per-field coverage on expansion', (tester) async {
    await mount(tester, sample('paired'));
    for (final entry in {
      '任务': 'build',
      'Agent': 'runner · codex',
      '运行时': 'codex',
      '协作模式': '混合协作',
      '目标': 'base',
    }.entries) {
      await tester.ensureVisible(find.text(entry.key));
      await tester.tap(find.text(entry.key));
      await tester.pumpAndSettle();
      expect(find.descendant(of: find.byType(ExpansionTile), matching: find.text(entry.value)), findsOneWidget);
    }
    await tester.tap(find.byType(ExpansionTile).first);
    await tester.pumpAndSettle();
    expect(find.text('缓存写入'), findsNWidgets(2));
    expect(tester.takeException(), isNull);
  });

  testWidgets('partial coverage allows timing only, failed acceptance suppresses both differences', (
    tester,
  ) async {
    await mount(tester, sample('partial_usage'));
    expect(find.textContaining('仅比较耗时'), findsOneWidget);
    expect(find.textContaining('快 25'), findsOneWidget);
    expect(find.textContaining('多用'), findsNothing);
    await mount(tester, sample('unaccepted'));
    expect(find.textContaining('未通过验收'), findsOneWidget);
    expect(find.textContaining('暂不比较'), findsOneWidget);
    expect(find.textContaining('%'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('unpaired goals explain the differing condition and support narrow screens', (tester) async {
    final data = sample('missing_baseline');
    data['goals'][0]['goalId'] = 'long-name-' * 12;
    data['comparisons'].add({'status': 'missing_hybrid', 'standard': data['goals'][0]});
    await mount(tester, data, width: 320, height: 800);
    expect(find.textContaining('起始代码不同'), findsOneWidget);
    expect(find.textContaining('%'), findsNothing);
    await tester.drag(find.byType(ListView), const Offset(0, -700));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    await tester.drag(find.byType(ListView), const Offset(0, 700));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byType(DropdownButton<String>));
    await tester.tap(find.byType(DropdownButton<String>));
    await tester.pumpAndSettle();
    await tester.tap(find.textContaining('  /  —').last);
    await tester.pumpAndSettle();
    expect(find.textContaining('缺少同条件的混合协作记录'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('empty project leaves usage unknown', (tester) async {
    await mount(tester, {});
    expect(find.text('独立聊天用量'), findsNothing);
    expect(find.textContaining('暂无可比目标'), findsOneWidget);
    expect(find.text('暂无该维度的执行记录'), findsOneWidget);
    expect(find.text('未知'), findsNWidgets(6));
    expect(tester.takeException(), isNull);
  });

  for (final width in [320.0, 390.0]) {
    testWidgets('chat totals stay separate and expandable at ${width.toInt()} pixels', (tester) async {
      final data = sample('paired');
      final first = '会话名称较长' * 10;
      data['chats'] = [
        {'title': first, 'requests': 4, 'reported': 3, 'totalTokens': 1234},
        {'title': '无用量', 'requests': 2, 'reported': 0, 'totalTokens': null},
        {'title': '会话三', 'requests': 1, 'reported': 1, 'totalTokens': 65},
      ];
      await mount(tester, data, width: width, height: 700);
      expect(find.text('实报合计  1,299 Token'), findsOneWidget);
      expect(find.text('覆盖 4/7 次请求'), findsOneWidget);
      expect(find.text('1,200'), findsOneWidget);
      await tester.tap(find.text('查看 3 个会话'));
      await tester.pumpAndSettle();
      expect(find.text(first), findsOneWidget);
      expect(find.textContaining('未知 Token   ·   覆盖 0/2 次'), findsOneWidget);
      await tester.ensureVisible(find.text('用量明细'));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets('chat-only snapshots do not invent worker totals or fill missing reports with zero', (tester) async {
    await mount(
      tester,
      {
        'chats': [
          {'title': '新对话', 'requests': 1, 'reported': 0, 'totalTokens': null},
        ],
      },
      width: 320,
      height: 600,
    );
    expect(find.text('实报合计  未知 Token'), findsOneWidget);
    expect(find.text('任务用量'), findsNothing);
    expect(find.text('模式对比'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a live report stays visible with partial coverage and no worker delta', (tester) async {
    final data = sample('partial_usage');
    final run = data['goals'][1];
    run['totalTokens'] = 765;
    run['partialCoverage'] = {'totalTokens': 2};
    run['messages'] = 12;
    run['estimatedMessageTokens'] = 65;
    await mount(tester, data);
    expect(find.textContaining('765 Token'), findsWidgets);
    expect(find.textContaining('完整 0/2 次 · 部分 2 次'), findsWidgets);
    expect(find.textContaining('消息 12 条   ·   正文估算 65 Token'), findsOneWidget);
    expect(find.textContaining('执行用量不完整'), findsOneWidget);
    expect(find.textContaining('多用'), findsNothing);
    expect(tester.takeException(), isNull);
  });
}
