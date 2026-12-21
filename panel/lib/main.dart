import 'dart:io';
import 'package:flutter/material.dart';
import 'project_launcher.dart';

void main(List<String> args) {
  runApp(
    ProjectLauncher(environment: {...Platform.environment, if (args.contains('--demo')) 'BRIDGE_PANEL_DEMO': '1'}),
  );
}
