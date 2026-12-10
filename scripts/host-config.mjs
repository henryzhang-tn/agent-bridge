#!/usr/bin/env node
// Print configuration only; never writes the user's host settings or credentials.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HOSTS } from '../plugins/agent-bridge/scripts/destination.mjs';

const [host, directory] = process.argv.slice(2);
if (!HOSTS.includes(host) || (directory && !path.isAbsolute(directory))) {
  process.stderr.write(`Usage: node scripts/host-config.mjs ${HOSTS.join('|')} [ABSOLUTE_PLUGIN_DIR]\n`);
  process.exit(1);
}
const root = fs.realpathSync(directory || fileURLToPath(new URL('../plugins/agent-bridge/', import.meta.url)));
const server = { command: process.execPath, args: [path.join(root, 'scripts/mcp-server.mjs')], env: { AGENT_BRIDGE_HOST: host } };
const skills = path.join(root, 'skills');
let config = { mcpServers: { agent_bridge: server } };
if (host === 'hermes') {
  config = { mcp_servers: { agent_bridge: server }, skills: { external_dirs: [skills] } };
} else if (host === 'deepseek') {
  // Cordis accepts JSON as YAML. Register a global provider while leaving the
  // native profile's own skill provider and search roots intact.
  config = [{ insert: [
    { id: 'mcp-agent-bridge', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'agent_bridge', transport: 'stdio', ...server } },
    { id: 'skill-agent-bridge', name: '@deepseek-ai/dsh-skill-filesystem', config: {
      providerName: 'agent-bridge', includeDefaultRoots: false, customSkillDirs: [skills],
    } },
  ] }];
}
console.log(JSON.stringify(config, null, 2));
